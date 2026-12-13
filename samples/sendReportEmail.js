/**
 * Mahali — functions/index.js (excerpt): callable Cloud Function that emails the daily report via Resend.
 * Copied from the real project. The API key and sender come from Firebase secrets, never from code.
 * The default sender is replaced with a placeholder.
 *
 * الحماية (الإصدار 2):
 * - المرسِل لازم يكون موظف/مدير له ملف في users و isActive == true.
 * - المستلم لازم يكون: بريد موظف/مدير نشط، أو موجود في settings/shop.reportRecipients.
 *   (يمنع استخدام الدالة لإرسال سبام لأي بريد في العالم.)
 * - حد أقصى DAILY_LIMIT رسالة لكل مستخدم في اليوم.
 */
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');

initializeApp();
const db = getFirestore();

const resendApiKey = defineSecret('RESEND_API_KEY');
const reportFromEmail = defineSecret('REPORT_FROM_EMAIL');

const DAILY_LIMIT = 20;
const MAX_BODY = 100000;

function isValidEmail(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function todayKey(date = new Date()) {
  // يوم بتوقيت فلسطين حتى يتصفّر العدّاد في منتصف الليل المحلي
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Gaza',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

async function assertActiveCaller(uid) {
  const snap = await db.doc(`users/${uid}`).get();
  if (!snap.exists || snap.get('isActive') !== true) {
    throw new HttpsError('permission-denied', 'حسابك غير مفعّل لإرسال التقارير');
  }
  return snap;
}

async function isAllowedRecipient(email) {
  const staff = await db
    .collection('users')
    .where('email', '==', email)
    .where('isActive', '==', true)
    .limit(1)
    .get();
  if (!staff.empty) return true;

  const settings = await db.doc('settings/shop').get();
  const list = settings.exists ? settings.get('reportRecipients') : null;
  if (Array.isArray(list)) {
    return list.some((e) => typeof e === 'string' && e.trim().toLowerCase() === email);
  }
  return false;
}

async function consumeQuota(uid) {
  const day = todayKey();
  const ref = db.doc(`rateLimits/report_${uid}_${day}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const count = snap.exists ? snap.get('count') || 0 : 0;
    if (count >= DAILY_LIMIT) {
      throw new HttpsError(
        'resource-exhausted',
        `وصلت الحد اليومي (${DAILY_LIMIT} تقرير) — جرّب بكرة أو استخدم «حفظ تقرير»`,
      );
    }
    tx.set(
      ref,
      {
        uid,
        day,
        count: FieldValue.increment(1),
        // فعّلي TTL على هذا الحقل من Console لحذف السجلات القديمة تلقائياً
        expiresAt: Timestamp.fromMillis(Date.now() + 3 * 24 * 60 * 60 * 1000),
      },
      { merge: true },
    );
  });
}

exports.sendReportEmail = onCall(
  {
    region: 'us-central1',
    secrets: [resendApiKey, reportFromEmail],
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'يجب تسجيل الدخول');
    }
    const uid = request.auth.uid;

    const to = typeof request.data?.to === 'string' ? request.data.to.trim().toLowerCase() : '';
    const subject = request.data?.subject;
    const body = request.data?.body;

    if (!isValidEmail(to)) {
      throw new HttpsError('invalid-argument', 'بريد المستلم غير صالح');
    }
    if (typeof subject !== 'string' || subject.trim().length === 0) {
      throw new HttpsError('invalid-argument', 'عنوان الرسالة مطلوب');
    }
    if (typeof body !== 'string' || body.trim().length === 0) {
      throw new HttpsError('invalid-argument', 'محتوى التقرير مطلوب');
    }
    if (body.length > MAX_BODY) {
      throw new HttpsError('invalid-argument', 'التقرير طويل جداً');
    }

    await assertActiveCaller(uid);

    if (!(await isAllowedRecipient(to))) {
      throw new HttpsError(
        'permission-denied',
        'هذا البريد غير مسموح — استخدم بريد موظف في الدكان أو اطلب من المدير إضافته',
      );
    }

    const apiKey = resendApiKey.value();
    const from = reportFromEmail.value() || '<SHOP_NAME> <reports@example.com>';
    if (!apiKey) {
      throw new HttpsError(
        'failed-precondition',
        'مفتاح البريد غير مضبوط — راجع إعداد Cloud Functions',
      );
    }

    // نحسب المحاولة قبل الإرسال حتى لا يتجاوز أحد الحد بطلبات متوازية
    await consumeQuota(uid);

    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject: subject.trim().slice(0, 250),
        text: body,
      }),
    });

    if (!response.ok) {
      const detail = await response.text();
      console.error('Resend failed', response.status, detail);
      throw new HttpsError('internal', 'تعذّر إرسال البريد من السيرفر');
    }

    return { ok: true };
  },
);
