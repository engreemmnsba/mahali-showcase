// Mahali — functions/migrate_to_multishop.js (excerpt). Trimmed: settings/users migration and the verification report.

/**
 * هجرة بيانات single-tenant → multi-shop (لمشروع Firebase تجريبي أولاً).
 *
 * Callables:
 *   1) migrateToMultiShop
 *      body: {
 *        confirm: true,             // مطلوب للتنفيذ (ما عدا dryRun)
 *        dryRun: false,             // عدّ / خطط فقط بدون كتابة
 *        shopId: "default",
 *        shopName: "المحل الرئيسي"
 *      }
 *   2) verifyMultiShopMigration
 *      body: { shopId?: "default" }
 *      → يقارن أعداد المستندات جذر vs shops/{shopId}/... ويُرجع تقريراً
 *
 * السلوك:
 * - idempotent: لا يعيد كتابة مستند الوجهة إن وُجد بنفس الـ id
 * - batches ≤ 500 عملية
 * - لا يحذف الجذر؛ يضع isMigrated: true على المستندات القديمة بعد النسخ
 * - users تبقى بالجذر + shops: { [shopId]: role } + isMigrated
 *
 * لا تُشغَّل على بيانات إنتاج حقيقية من هذه الخطوة.
 */
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { assertSuperAdmin } = require('./super_admin');

const DEFAULT_SHOP_ID = 'default';

/** كولكشنات تُنسخ تحت shops/{shopId}/... */
const SHOP_COLLECTIONS = [
  'products',
  'paymentMethods',
  'customers',
  'sales',
  'expenses',
  'customerTransactions',
  'activityLogs',
];

/** حد Firestore الرسمي للكتابة في batch واحد */
const BATCH_LIMIT = 500;

const CALLABLE_OPTS = {
  region: 'us-central1',
  timeoutSeconds: 540,
  memory: '512MiB',
};

function assertShopId(shopId) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(shopId)) {
    throw new HttpsError('invalid-argument', 'shopId غير صالح');
  }
}

function resolveShopId(data) {
  const raw =
    typeof data?.shopId === 'string' && data.shopId.trim()
      ? data.shopId.trim()
      : DEFAULT_SHOP_ID;
  assertShopId(raw);
  return raw;
}

/**
 * يطبّق عمليات على batches بحد أقصى BATCH_LIMIT.
 * @returns {Promise<number>} عدد الـ batches التي اُلتزمت
 */
async function commitInBatches(db, ops) {
  if (!ops.length) return 0;

  let batch = db.batch();
  let count = 0;
  let batches = 0;

  for (const apply of ops) {
    apply(batch);
    count += 1;
    if (count >= BATCH_LIMIT) {
      await batch.commit();
      batches += 1;
      batch = db.batch();
      count = 0;
    }
  }
  if (count > 0) {
    await batch.commit();
    batches += 1;
  }
  return batches;
}


/**
 * ينسخ كولكشن جذري → shops/{shopId}/{name} مع الحفاظ على IDs.
 * يتخطى الوجهة إن وُجدت؛ يعلّم المصدر isMigrated إن لم يكن معلّماً.
 */
async function migrateCollection(db, collectionName, shopId, { dryRun }) {
  const sourceSnap = await db.collection(collectionName).get();
  const destCol = db.collection(`shops/${shopId}/${collectionName}`);
  const destSnap = await destCol.get();
  const destIds = new Set(destSnap.docs.map((d) => d.id));

  const ops = [];
  let copied = 0;
  let skippedExistingDest = 0;
  let markedMigrated = 0;
  let alreadyMarked = 0;

  for (const doc of sourceSnap.docs) {
    const data = doc.data() || {};
    const destExists = destIds.has(doc.id);

    if (!destExists) {
      copied += 1;
      const payload = { ...data };
      // لا ننسخ علم الهجرة إلى المسار الجديد
      delete payload.isMigrated;
      delete payload.migratedAt;
      ops.push((batch) => {
        batch.set(destCol.doc(doc.id), payload, { merge: false });
      });
    } else {
      skippedExistingDest += 1;
    }

    if (data.isMigrated === true) {
      alreadyMarked += 1;
    } else {
      markedMigrated += 1;
      ops.push((batch) => {
        batch.set(
          doc.ref,
          {
            isMigrated: true,
            migratedAt: FieldValue.serverTimestamp(),
            migratedToShopId: shopId,
          },
          { merge: true },
        );
      });
    }
  }

  let batches = 0;
  if (!dryRun && ops.length > 0) {
    batches = await commitInBatches(db, ops);
  }

  return {
    collection: collectionName,
    destPath: `shops/${shopId}/${collectionName}`,
    sourceCount: sourceSnap.size,
    destCountBefore: destSnap.size,
    copied,
    skippedExistingDest,
    markedMigrated,
    alreadyMarked,
    batchesCommitted: dryRun ? 0 : batches,
    dryRunPlannedOps: dryRun ? ops.length : undefined,
  };
}

// ... migrateSettingsApp(), migrateUsers() (users stay at the root and get shops[shopId] = role),
//     buildVerificationReport() (root vs shops/{shopId} counts + isMigrated coverage) removed.

async function setMaintenance(db, inMaintenance, extra = {}) {
  await db.doc('_migration/status').set(
    {
      inMaintenance: !!inMaintenance,
      updatedAt: FieldValue.serverTimestamp(),
      ...extra,
    },
    { merge: true },
  );
}

/** تفعيل/إلغاء وضع الصيانة يدوياً — سوبر-أدمن فقط (claim admin=true). */
exports.setMigrationMaintenance = onCall(CALLABLE_OPTS, async (request) => {
  assertSuperAdmin(request);
  const inMaintenance = request.data?.inMaintenance === true;
  const db = getFirestore();
  await setMaintenance(db, inMaintenance, {
    setByUid: request.auth.uid,
  });
  return { ok: true, inMaintenance };
});

exports.migrateToMultiShop = onCall(CALLABLE_OPTS, async (request) => {
  assertSuperAdmin(request);

  const dryRun = request.data?.dryRun === true;
  const confirm = request.data?.confirm === true;
  const shopId = resolveShopId(request.data);
  const shopName =
    typeof request.data?.shopName === 'string' && request.data.shopName.trim()
      ? request.data.shopName.trim()
      : 'المحل الرئيسي';
  const manageMaintenance = request.data?.manageMaintenance !== false;

  if (!dryRun && !confirm) {
    throw new HttpsError(
      'failed-precondition',
      'للتفيذ الفعلي مرّر confirm: true (أو dryRun: true للتخطيط فقط)',
    );
  }

  const db = getFirestore();
  const shopRef = db.doc(`shops/${shopId}`);
  const existingShop = await shopRef.get();

  const migration = {
    dryRun,
    shopId,
    shopName,
    callerUid: request.auth.uid,
    shopAlreadyExisted: existingShop.exists,
    note: 'Root data is never deleted; old docs get isMigrated=true',
    settings: null,
    collections: [],
    users: null,
    verification: null,
    maintenance: null,
  };

  if (!dryRun && manageMaintenance) {
    await setMaintenance(db, true, {
      reason: 'migrateToMultiShop',
      setByUid: request.auth.uid,
    });
    migration.maintenance = { enabledAtStart: true };
  }

  try {
    if (!dryRun) {
      await shopRef.set(
        {
          name: existingShop.exists
            ? existingShop.data()?.name ?? shopName
            : shopName,
          createdAt: existingShop.exists
            ? existingShop.data()?.createdAt ?? FieldValue.serverTimestamp()
            : FieldValue.serverTimestamp(),
          migratedFromRoot: true,
          migratedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      // يمنع bootstrap «أول محل» في الكلاينت بعد الهجرة
      await db.doc('settings/system').set(
        {
          bootstrapped: true,
          updatedAt: FieldValue.serverTimestamp(),
          source: 'migrateToMultiShop',
        },
        { merge: true },
      );
    }

    migration.settings = await migrateSettingsApp(db, shopId, { dryRun });

    for (const name of SHOP_COLLECTIONS) {
      migration.collections.push(
        await migrateCollection(db, name, shopId, { dryRun }),
      );
    }

    migration.users = await migrateUsers(db, shopId, { dryRun });

    if (!dryRun) {
      migration.verification = await buildVerificationReport(db, shopId);
    } else {
      migration.verification = {
        skipped: true,
        reason: 'dryRun — استدعِ verifyMultiShopMigration بعد التنفيذ الفعلي',
      };
    }
  } finally {
    if (!dryRun && manageMaintenance) {
      await setMaintenance(db, false, {
        reason: 'migrateToMultiShop_done',
        setByUid: request.auth.uid,
      });
      migration.maintenance = {
        ...(migration.maintenance || {}),
        disabledAtEnd: true,
      };
    }
  }

  console.log('[migrateToMultiShop]', JSON.stringify(migration, null, 2));

  return { ok: true, migration };
});
