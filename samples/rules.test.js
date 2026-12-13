// Mahali — rules_test/rules.test.js (excerpt)
// Firestore emulator tests with @firebase/rules-unit-testing + mocha.
// The full file has 63 test cases in 9 describe blocks; this excerpt keeps setup and 3 blocks.
// Test data names replaced with neutral placeholders.

const fs = require('fs');
const path = require('path');
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require('@firebase/rules-unit-testing');
const {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  getDocs,
  writeBatch,
  increment,
  serverTimestamp,
  Timestamp,
} = require('firebase/firestore');

const DAY = 24 * 60 * 60 * 1000;
let env;

const perms = (o = {}) => ({
  canViewSales: false,
  canViewExpenses: false,
  canViewAccounts: false,
  canEditSales: false,
  canDeleteSales: false,
  ...o,
});

const user = (role, permissions, isActive = true) => ({
  name: role,
  email: `${role}@shop.test`,
  role: role === 'admin' ? 'admin' : 'employee',
  isActive,
  permissions,
  createdAt: Timestamp.now(),
});

const saleDoc = (over = {}) => ({
  customerName: 'زبون 1',
  customerId: null,
  amount: 10,
  paymentType: 'cash',
  createdBy: 'seller',
  createdAt: Timestamp.now(),
  isDeleted: false,
  ...over,
});

const txDoc = (over = {}) => ({
  customerId: 'c1',
  type: 'payment',
  amount: 5,
  createdBy: 'seller',
  createdAt: Timestamp.now(),
  isDeleted: false,
  ...over,
});

// المستخدمون:
// admin  = مدير
// seller = موظف بيع فقط (بدون أي صلاحية)
// clerk  = يشوف السجلات + يحذف + مصروفات
// editor = يشوف السجلات + يعدّل فقط
// off    = موظف معطّل
// stranger = حساب Auth بدون ملف موظف (أي شخص على الإنترنت)
async function seed() {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users/admin'), user('admin', perms()));
    await setDoc(doc(db, 'users/seller'), user('seller', perms()));
    await setDoc(
      doc(db, 'users/clerk'),
      user('clerk', perms({ canViewSales: true, canDeleteSales: true, canViewExpenses: true })),
    );
    await setDoc(
      doc(db, 'users/editor'),
      user('editor', perms({ canViewSales: true, canEditSales: true })),
    );
    await setDoc(doc(db, 'users/off'), user('off', perms({ canViewSales: true }), false));

    await setDoc(doc(db, 'customers/c1'), { name: 'زبون 1', phone: '<PHONE>', balance: -20 });
    await setDoc(doc(db, 'customers/c0'), { name: 'زبون 2', phone: '', balance: 0 });

    await setDoc(
      doc(db, 'sales/s1'),
      saleDoc({ paymentType: 'debt', customerId: 'c1', amount: 20 }),
    );
    await setDoc(doc(db, 'sales/gone'), saleDoc({ isDeleted: true }));
    await setDoc(
      doc(db, 'customerTransactions/t1'),
      txDoc({ type: 'sale', amount: 20, saleId: 's1' }),
    );
    await setDoc(doc(db, 'customerTransactions/p1'), txDoc());
    await setDoc(
      doc(db, 'customerTransactions/pDone'),
      txDoc({ isDeleted: true, cancelledBy: 'admin' }),
    );
    await setDoc(doc(db, 'expenses/e1'), {
      amount: 15,
      note: 'مصروف',
      createdBy: 'clerk',
      createdAt: Timestamp.now(),
      isDeleted: false,
    });
    await setDoc(doc(db, 'products/p1'), { name: 'منتج', price: 5, isActive: true });
    await setDoc(doc(db, 'rateLimits/x'), { count: 1 });
  });
}

const as = (uid) => env.authenticatedContext(uid).firestore();
const anon = () => env.unauthenticatedContext().firestore();

before(async () => {
  const rules = fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8');
  env = await initializeTestEnvironment({
    projectId: 'demo-mahali',
    firestore: { rules },
  });
});

after(async () => {
  if (env) await env.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await seed();
});

describe('sales — الإنشاء', () => {
  const create = (uid, data) =>
    setDoc(doc(collection(as(uid), 'sales')), { ...data, serverCreatedAt: serverTimestamp() });

  it('موظف نشط يسجّل بيع باسمه', async () => {
    await assertSucceeds(create('seller', saleDoc()));
  });

  it('غريب بدون ملف موظف: مرفوض', async () => {
    await assertFails(create('stranger', saleDoc({ createdBy: 'stranger' })));
  });

  it('موظف معطّل: مرفوض (حتى لو انكتب أوفلاين قبل التعطيل)', async () => {
    await assertFails(create('off', saleDoc({ createdBy: 'off' })));
  });

  it('غير مسجّل: مرفوض', async () => {
    await assertFails(setDoc(doc(collection(anon(), 'sales')), saleDoc()));
  });

  it('ما بقدر يسجّل باسم موظف ثاني', async () => {
    await assertFails(create('seller', saleDoc({ createdBy: 'clerk' })));
  });

  it('مبلغ سالب / صفر / نص: مرفوض', async () => {
    await assertFails(create('seller', saleDoc({ amount: -5 })));
    await assertFails(create('seller', saleDoc({ amount: 0 })));
    await assertFails(create('seller', saleDoc({ amount: '10' })));
  });

  it('نوع دفع غير معروف: مرفوض', async () => {
    await assertFails(create('seller', saleDoc({ paymentType: 'gift' })));
  });

  it('دين بدون زبون: مرفوض', async () => {
    await assertFails(create('seller', saleDoc({ paymentType: 'debt', customerId: null })));
  });

  it('تاريخ قديم 40 يوم (تلاعب بساعة الجوال): مرفوض', async () => {
    await assertFails(
      create('seller', saleDoc({ createdAt: Timestamp.fromMillis(Date.now() - 40 * DAY) })),
    );
  });

  it('تاريخ مستقبلي ساعة: مرفوض', async () => {
    await assertFails(
      create('seller', saleDoc({ createdAt: Timestamp.fromMillis(Date.now() + 60 * 60 * 1000) })),
    );
  });

  it('بيع أوفلاين قبل 20 يوم يترفع الآن: مقبول', async () => {
    await assertSucceeds(
      create('seller', saleDoc({ createdAt: Timestamp.fromMillis(Date.now() - 20 * DAY) })),
    );
  });

  it('serverCreatedAt مزوّر: مرفوض', async () => {
    await assertFails(
      setDoc(doc(collection(as('seller'), 'sales')), {
        ...saleDoc(),
        serverCreatedAt: Timestamp.fromMillis(Date.now() - DAY),
      }),
    );
  });

  it('بيع محذوف من البداية: مرفوض', async () => {
    await assertFails(create('seller', saleDoc({ isDeleted: true })));
  });
});

describe('customerTransactions', () => {
  const add = (uid, data) =>
    setDoc(doc(collection(as(uid), 'customerTransactions')), {
      ...data,
      serverCreatedAt: serverTimestamp(),
    });
  const cancel = (uid, id, by = uid) =>
    updateDoc(doc(as(uid), `customerTransactions/${id}`), {
      isDeleted: true,
      cancelledBy: by,
      cancelledAt: Timestamp.now(),
    });

  it('تسديد باسمي: مسموح', async () => {
    await assertSucceeds(add('seller', txDoc()));
  });

  it('باسم غيري أو نوع غريب: مرفوض', async () => {
    await assertFails(add('seller', txDoc({ createdBy: 'clerk' })));
    await assertFails(add('seller', txDoc({ type: 'gift' })));
  });

  it('موظف عادي ما بلغي تسديد', async () => {
    await assertFails(cancel('seller', 'p1'));
  });

  it('المدير يلغي تسديد', async () => {
    await assertSucceeds(cancel('admin', 'p1'));
  });

  it('إلغاء الملغي (عكس الرصيد مرتين): مرفوض حتى للمدير', async () => {
    await assertFails(cancel('admin', 'pDone'));
  });

  it('صلاحية الحذف تلغي فقط حركة مرتبطة ببيع', async () => {
    await assertSucceeds(cancel('clerk', 't1'));
    await assertFails(cancel('clerk', 'p1'));
  });

  it('cancelledBy لازم يكون أنا', async () => {
    await assertFails(cancel('admin', 'p1', 'seller'));
  });
});

// ─────────────────────────────────────────────
describe('batches كما يكتبها التطبيق', () => {
  it('بيع دين كامل (بيع + رصيد + حركة) من موظف بيع', async () => {
    const db = as('seller');
    const b = writeBatch(db);
    const s = doc(collection(db, 'sales'));
    b.set(s, { ...saleDoc({ paymentType: 'debt', customerId: 'c1', amount: 7 }), serverCreatedAt: serverTimestamp() });
    b.update(doc(db, 'customers/c1'), { balance: increment(-7) });
    b.set(doc(collection(db, 'customerTransactions')), {
      ...txDoc({ type: 'sale', amount: 7, saleId: s.id }),
      serverCreatedAt: serverTimestamp(),
    });
    await assertSucceeds(b.commit());
  });

  it('حذف بيع دين (بيع + رصيد + حركة) من صاحب صلاحية الحذف', async () => {
    const db = as('clerk');
    const b = writeBatch(db);
    const now = Timestamp.now();
    b.update(doc(db, 'sales/s1'), { isDeleted: true, deletedBy: 'clerk', deletedAt: now });
    b.update(doc(db, 'customers/c1'), { balance: increment(20) });
    b.update(doc(db, 'customerTransactions/t1'), { isDeleted: true, cancelledBy: 'clerk', cancelledAt: now });
    await assertSucceeds(b.commit());
  });

  it('batch فيه جزء مرفوض يُرفض كله (ما في رصيد بدون بيع)', async () => {
    const db = as('seller');
    const b = writeBatch(db);
    b.update(doc(db, 'customers/c1'), { balance: increment(20) });
    b.update(doc(db, 'sales/s1'), { isDeleted: true, deletedBy: 'seller', deletedAt: Timestamp.now() });
    await assertFails(b.commit());
  });
});
