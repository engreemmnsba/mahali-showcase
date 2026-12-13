// Mahali — functions/register_shop.js (copied from the real project).

/**
 * تسجيل ذاتي لمحل جديد (زائر بدون جلسة مسبقة).
 *
 * callable: registerShop
 * data: { shopName, adminEmail, adminPassword, displayName?, adminName? }
 * displayName افتراضياً = shopName، adminName افتراضياً = «المدير».
 *
 * ينشئ عبر Admin SDK: Auth user + shops/{id} (trial) + settings/app
 * + users/{uid} مع shops[shopId]=admin + settings/system.bootstrapped
 * Claims تُزامَن عبر onUserShopClaimsWrite.
 */
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');

const REGION = 'us-central1';
const TRIAL_DAYS = 15;
const MIN_NAME_LEN = 2;
const MIN_PASSWORD_LEN = 6;
const DEFAULT_ADMIN_NAME = 'المدير';

const CALLABLE_OPTS = {
  region: REGION,
  // زائر غير مسجّل — يجب أن تكون الدالة قابلة للاستدعاء بدون Auth
  invoker: 'public',
};

function trimStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isValidEmail(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function requireName(value, label) {
  const s = trimStr(value);
  if (s.length < MIN_NAME_LEN) {
    throw new HttpsError(
      'invalid-argument',
      `${label} قصير جداً أو فارغ (الحد الأدنى ${MIN_NAME_LEN} أحرف)`,
    );
  }
  return s;
}

/**
 * @returns {Promise<boolean>} true إذا البريد موجود مسبقاً
 */
async function emailAlreadyRegistered(auth, email) {
  try {
    await auth.getUserByEmail(email);
    return true;
  } catch (err) {
    if (err && err.code === 'auth/user-not-found') {
      return false;
    }
    console.error('[registerShop] getUserByEmail', err);
    throw new HttpsError('internal', 'تعذّر التحقق من البريد');
  }
}

exports.registerShop = onCall(CALLABLE_OPTS, async (request) => {
  const shopName = requireName(request.data?.shopName, 'اسم المحل');
  const displayName = trimStr(request.data?.displayName).length >= MIN_NAME_LEN
    ? trimStr(request.data.displayName)
    : shopName;
  // التسجيل القصير ما بيطلب اسم المدير — افتراضي «المدير» (نفس التطبيق)
  const rawAdminName = trimStr(request.data?.adminName);
  const adminName = rawAdminName.length >= MIN_NAME_LEN
    ? rawAdminName
    : DEFAULT_ADMIN_NAME;
  const adminEmail = trimStr(request.data?.adminEmail).toLowerCase();
  const adminPassword = typeof request.data?.adminPassword === 'string'
    ? request.data.adminPassword
    : '';

  if (!isValidEmail(adminEmail)) {
    throw new HttpsError('invalid-argument', 'البريد الإلكتروني غير صالح');
  }
  if (adminPassword.length < MIN_PASSWORD_LEN) {
    throw new HttpsError(
      'invalid-argument',
      `كلمة المرور قصيرة جداً (الحد الأدنى ${MIN_PASSWORD_LEN} أحرف)`,
    );
  }

  const auth = getAuth();
  const db = getFirestore();

  if (await emailAlreadyRegistered(auth, adminEmail)) {
    throw new HttpsError('already-exists', 'هذا البريد مسجّل مسبقاً');
  }

  let uid = null;
  try {
    const userRecord = await auth.createUser({
      email: adminEmail,
      password: adminPassword,
      displayName: adminName,
      emailVerified: false,
      disabled: false,
    });
    uid = userRecord.uid;

    const shopRef = db.collection('shops').doc();
    const shopId = shopRef.id;
    const now = Timestamp.now();
    const trialEndsAt = Timestamp.fromMillis(
      now.toMillis() + TRIAL_DAYS * 24 * 60 * 60 * 1000,
    );

    const batch = db.batch();

    batch.set(shopRef, {
      name: shopName,
      displayName,
      status: 'trial',
      trialStartedAt: now,
      trialEndsAt,
      ownerId: uid,
      createdAt: now,
    });

    batch.set(shopRef.collection('settings').doc('app'), {
      initialized: true,
      updatedAt: FieldValue.serverTimestamp(),
    });

    batch.set(
      db.doc('settings/system'),
      {
        bootstrapped: true,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );

    batch.set(db.doc(`users/${uid}`), {
      name: adminName,
      email: adminEmail,
      role: 'admin',
      isActive: true,
      createdAt: now,
      permissions: {
        canViewSales: true,
        canViewExpenses: true,
        canViewAccounts: true,
        canEditSales: true,
        canDeleteSales: true,
      },
      shops: { [shopId]: 'admin' },
    });

    // ملف العضوية — مصدر الحقيقة للصلاحيات في القواعد
    batch.set(shopRef.collection('members').doc(uid), {
      name: adminName,
      email: adminEmail,
      role: 'admin',
      isActive: true,
      permissions: {
        canViewSales: true,
        canViewExpenses: true,
        canViewAccounts: true,
        canEditSales: true,
        canDeleteSales: true,
      },
      createdAt: now,
      updatedAt: FieldValue.serverTimestamp(),
    });

    await batch.commit();

    console.log('[registerShop] ok', { shopId, uid });
    return {
      ok: true,
      shopId,
      uid,
      trialDays: TRIAL_DAYS,
    };
  } catch (err) {
    if (uid) {
      try {
        await auth.deleteUser(uid);
      } catch (rollbackErr) {
        console.error('[registerShop] rollback deleteUser failed', uid, rollbackErr);
      }
    }
    if (err instanceof HttpsError) {
      throw err;
    }
    if (err && err.code === 'auth/email-already-exists') {
      throw new HttpsError('already-exists', 'هذا البريد مسجّل مسبقاً');
    }
    if (err && err.code === 'auth/invalid-password') {
      throw new HttpsError('invalid-argument', 'كلمة المرور غير مقبولة');
    }
    console.error('[registerShop] failed', err);
    throw new HttpsError('internal', 'تعذّر إتمام التسجيل');
  }
});
