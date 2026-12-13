// Mahali — functions/sync_shop_claims.js (copied from the real project).

/**
 * مزامنة عضوية المحلات → Firebase Auth custom claims.
 *
 * Claims الشكل: { shops: { [shopId]: 'admin' | 'employee' }, admin?: true }
 *   admin:true = سوبر-أدمن المنصة (هجرة/صيانة) — يُحفظ عند مزامنة shops
 *
 * 1) onUserShopClaimsWrite — trigger على users/{uid}
 * 2) syncUserShopClaims — callable يُستدعى من التطبيق بعد تعديل shops
 *    ثم الكلاينت يعمل getIdToken(true) فوراً
 */
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');

const REGION = 'us-central1';

/**
 * يصفّي map المحلات إلى قيم مسموحة فقط (حجم الـ claims محدود ~1000 بايت).
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
function normalizeShopsMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    const shopId = String(key || '').trim();
    if (!shopId || shopId.length > 64) continue;
    const role = String(value || '').trim();
    if (role !== 'admin' && role !== 'employee') continue;
    out[shopId] = role;
  }
  return out;
}

function shopsEqual(a, b) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i] || a[ka[i]] !== b[kb[i]]) return false;
  }
  return true;
}

/**
 * يضبط claims.shops مع الحفاظ على باقي الـ claims إن وُجدت.
 * @returns {Promise<{ shops: Record<string, string>, changed: boolean }>}
 */
async function applyShopClaims(uid, shopsInput) {
  const shops = normalizeShopsMap(shopsInput);
  const auth = getAuth();
  const user = await auth.getUser(uid);
  const existing = user.customClaims || {};
  const prevShops = normalizeShopsMap(existing.shops);

  if (shopsEqual(prevShops, shops)) {
    return { shops, changed: false };
  }

  const nextClaims = { ...existing, shops };
  // لا نترك حقولاً ضخمة بالغلط
  delete nextClaims.shopId;
  // الحفاظ على سوبر-أدمن المنصة إن وُجد
  if (existing.admin === true) {
    nextClaims.admin = true;
  }

  await auth.setCustomUserClaims(uid, nextClaims);
  console.log('[shopClaims] set', uid, JSON.stringify(shops));
  return { shops, changed: true };
}

exports.applyShopClaims = applyShopClaims;
exports.normalizeShopsMap = normalizeShopsMap;

/** Trigger: أي كتابة على users/{uid} تزامن shops → claims */
exports.onUserShopClaimsWrite = onDocumentWritten(
  {
    document: 'users/{uid}',
    region: REGION,
  },
  async (event) => {
    const uid = event.params.uid;
    const after = event.data?.after;
    if (!after || !after.exists) {
      // حذف المستخدم — نفرّغ shops بالـ claims
      try {
        await applyShopClaims(uid, {});
      } catch (e) {
        console.error('[onUserShopClaimsWrite] clear failed', uid, e);
      }
      return;
    }

    const beforeShops = normalizeShopsMap(event.data?.before?.data()?.shops);
    const afterShops = normalizeShopsMap(after.data()?.shops);
    if (shopsEqual(beforeShops, afterShops)) {
      return;
    }

    try {
      await applyShopClaims(uid, afterShops);
    } catch (e) {
      console.error('[onUserShopClaimsWrite] failed', uid, e);
      throw e;
    }
  },
);

/**
 * Callable: مزامنة فورية (قبل getIdToken على الكلاينت).
 * body: { uid?: string } — افتراضي المستخدم الحالي؛ الأدمن يمرّر uid لموظف.
 */
exports.syncUserShopClaims = onCall({ region: REGION }, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'يجب تسجيل الدخول');
  }

  const callerUid = request.auth.uid;
  let targetUid = callerUid;
  if (typeof request.data?.uid === 'string' && request.data.uid.trim()) {
    targetUid = request.data.uid.trim();
  }

  const db = getFirestore();
  const snap = await db.doc(`users/${targetUid}`).get();
  if (!snap.exists) {
    throw new HttpsError('not-found', 'ملف المستخدم غير موجود');
  }

  if (targetUid !== callerUid) {
    // المسموح: أدمن نشط في محل الهدف عضو فيه — أو كان عضو فيه (إزالة).
    // نفحص members (مصدر الحقيقة) ومالك المحل، مش role العام.
    const targetShops = Object.keys(normalizeShopsMap(snap.data()?.shops));
    const editFor = typeof snap.data()?.shopsEditFor === 'string'
      ? [snap.data().shopsEditFor]
      : [];
    const candidates = [...new Set([...targetShops, ...editFor])];
    let allowed = false;
    for (const sid of candidates) {
      const [shopSnap, memberSnap] = await Promise.all([
        db.doc(`shops/${sid}`).get(),
        db.doc(`shops/${sid}/members/${callerUid}`).get(),
      ]);
      if (shopSnap.exists && shopSnap.data()?.ownerId === callerUid) {
        allowed = true;
        break;
      }
      const m = memberSnap.data();
      if (memberSnap.exists && m?.role === 'admin' && m?.isActive !== false) {
        allowed = true;
        break;
      }
    }
    if (!allowed) {
      throw new HttpsError(
        'permission-denied',
        'لا صلاحية لمزامنة claims لمستخدم آخر',
      );
    }
  }

  try {
    const result = await applyShopClaims(targetUid, snap.data()?.shops);
    return { ok: true, uid: targetUid, ...result };
  } catch (e) {
    console.error('[syncUserShopClaims]', targetUid, e);
    throw new HttpsError('internal', 'فشل ضبط صلاحيات المحل على التوكن');
  }
});
