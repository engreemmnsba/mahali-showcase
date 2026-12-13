/**
 * Mahali — scripts/multishop_isolation_test.mjs (excerpt)
 * Firestore emulator test for cross-shop isolation and per-shop permissions.
 * The full file has 117 checks in 9 groups; this excerpt keeps setup and groups 1, 3, 5 and 7.
 * Project ID and test emails replaced with neutral placeholders.
 */
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Timestamp,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  increment,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const PROJECT_ID = 'demo-mahali-test';
const A = 'shop_a_demo';
const B = 'shop_b_demo';
const C = 'shop_c_owned_by_admin_a';

const rules = readFileSync(join(ROOT, 'firestore.rules'), 'utf8');

const FULL = {
  canViewSales: true,
  canViewExpenses: true,
  canViewAccounts: true,
  canEditSales: true,
  canDeleteSales: true,
};
// كاشير: بيبيع بس، بدون أي صلاحية عرض
const NONE = {
  canViewSales: false,
  canViewExpenses: false,
  canViewAccounts: false,
  canEditSales: false,
  canDeleteSales: false,
};
// حسابات بس (زبائن + تجار) بدون مبيعات
const ACCOUNTS_ONLY = {
  canViewSales: false,
  canViewExpenses: false,
  canViewAccounts: true,
  canEditSales: false,
  canDeleteSales: false,
};
const SALES_ONLY = {
  canViewSales: true,
  canViewExpenses: false,
  canViewAccounts: false,
  canEditSales: false,
  canDeleteSales: false,
};

function trialShop(ownerId, days = 15) {
  const now = Date.now();
  return {
    name: 'محل',
    ownerId,
    status: 'trial',
    trialStartedAt: Timestamp.fromMillis(now),
    trialEndsAt: Timestamp.fromMillis(now + days * 24 * 3600 * 1000),
    createdAt: Timestamp.fromMillis(now),
  };
}

async function seed(env) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'shops', A), trialShop('admin_a'));
    await setDoc(doc(db, 'shops', B), trialShop('owner_b'));
    await setDoc(doc(db, 'shops', C), trialShop('admin_a'));
    await setDoc(doc(db, 'settings', 'app'), { latestBuild: 4 });

    await setDoc(doc(db, 'shops', A, 'products', 'pa1'), { name: 'أ', price: 10, isActive: true });
    await setDoc(doc(db, 'shops', B, 'products', 'pb1'), { name: 'ب', price: 20, isActive: true });
    await setDoc(doc(db, 'shops', A, 'customers', 'ca1'), { name: 'زبون أ', balance: 0 });
    await setDoc(doc(db, 'shops', B, 'customers', 'cb1'), { name: 'زبون ب', balance: -5 });
    await setDoc(doc(db, 'shops', A, 'sales', 'sa1'), { amount: 5, paymentType: 'cash' });
    await setDoc(doc(db, 'shops', A, 'customerTransactions', 'tx1'), {
      customerId: 'ca1', type: 'payment', amount: 5,
    });
    // خصوصية الموظفين جوّا المحل الواحد
    await setDoc(doc(db, 'shops', A, 'sales', 'sa_cash'), { amount: 7, paymentType: 'cash', createdBy: 'cash_a' });
    await setDoc(doc(db, 'shops', A, 'sales', 'sa_admin'), { amount: 9, paymentType: 'cash', createdBy: 'admin_a' });
    await setDoc(doc(db, 'shops', A, 'expenses', 'ea1'), { amount: 30, note: 'كهرباء', createdBy: 'admin_a' });
    await setDoc(doc(db, 'shops', A, 'customerTransactions', 'tx_cash'), {
      customerId: 'ca1', type: 'sale', amount: 7, saleId: 'sa_cash', createdBy: 'cash_a',
    });

    const user = (name, shops, role = 'employee') => ({
      name, email: `${name}@example.test`, role, isActive: true, permissions: SALES_ONLY, shops,
    });
    await setDoc(doc(db, 'users', 'admin_a'), user('admin_a', { [A]: 'admin' }, 'admin'));
    await setDoc(doc(db, 'users', 'owner_b'), user('owner_b', { [B]: 'admin' }, 'admin'));
    await setDoc(doc(db, 'users', 'mgr_a'), user('mgr_a', { [A]: 'admin' }, 'admin'));
    await setDoc(doc(db, 'users', 'emp_a'), user('emp_a', { [A]: 'employee' }));
    await setDoc(doc(db, 'users', 'emp_a_off'), user('emp_a_off', { [A]: 'employee' }));

    const member = (name, role, isActive = true, permissions = SALES_ONLY) => ({
      name, email: `${name}@example.test`, role, isActive, permissions,
    });
    await setDoc(doc(db, 'shops', A, 'members', 'admin_a'), member('admin_a', 'admin', true, FULL));
    await setDoc(doc(db, 'shops', A, 'members', 'mgr_a'), member('mgr_a', 'admin', true, FULL));
    await setDoc(doc(db, 'shops', A, 'members', 'emp_a'), member('emp_a', 'employee'));
    await setDoc(doc(db, 'shops', A, 'members', 'emp_a_off'), member('emp_a_off', 'employee', false));
    await setDoc(doc(db, 'users', 'cash_a'), user('cash_a', { [A]: 'employee' }));
    await setDoc(doc(db, 'shops', A, 'members', 'cash_a'), member('cash_a', 'employee', true, NONE));
    await setDoc(doc(db, 'shops', B, 'members', 'owner_b'), member('owner_b', 'admin', true, FULL));

    // ديون التجار
    await setDoc(doc(db, 'users', 'acc_a'), user('acc_a', { [A]: 'employee' }));
    await setDoc(doc(db, 'shops', A, 'members', 'acc_a'), member('acc_a', 'employee', true, ACCOUNTS_ONLY));
    await setDoc(doc(db, 'shops', A, 'suppliers', 'sup_a'), { name: 'تاجر أ', phone: '', balance: 0, createdBy: 'admin_a' });
    await setDoc(doc(db, 'shops', A, 'suppliers', 'sup_a_debt'), { name: 'تاجر مدين', phone: '', balance: 100, createdBy: 'admin_a' });
    await setDoc(doc(db, 'shops', B, 'suppliers', 'sup_b'), { name: 'تاجر ب', phone: '', balance: 50, createdBy: 'owner_b' });
    await setDoc(doc(db, 'shops', A, 'supplierTransactions', 'stx1'), {
      supplierId: 'sup_a_debt', type: 'purchase', amount: 100, createdBy: 'admin_a', isDeleted: false,
    });
  });
}

async function run() {
  const env = await initializeTestEnvironment({ projectId: PROJECT_ID, firestore: { rules } });
  const results = [];
  const check = async (name, fn) => {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`  PASS  ${name}`);
    } catch (e) {
      results.push({ name, ok: false });
      console.error(`  FAIL  ${name}\n        ${e?.message || e}`);
    }
  };

  try {
    await seed(env);
    const as = (uid) => env.authenticatedContext(uid).firestore();
    const empA = as('emp_a');
    const empOff = as('emp_a_off');
    const adminA = as('admin_a');
    const mgrA = as('mgr_a');
    const ownerB = as('owner_b');
    const stranger = as('stranger');

    console.log('\n=== 1) عزل البيانات بين المحلات ===');
    await check('1.1 موظف أ يقرأ منتج أ', () => assertSucceeds(getDoc(doc(empA, 'shops', A, 'products', 'pa1'))));
    await check('1.2 موظف أ لا يقرأ منتج ب', () => assertFails(getDoc(doc(empA, 'shops', B, 'products', 'pb1'))));
    await check('1.3 موظف أ لا يقرأ زبون ب', () => assertFails(getDoc(doc(empA, 'shops', B, 'customers', 'cb1'))));
    await check('1.4 موظف أ لا يعدّل منتج ب', () => assertFails(updateDoc(doc(empA, 'shops', B, 'products', 'pb1'), { price: 99 })));
    await check('1.5 موظف أ لا يكتب منتج بمحل ب', () => assertFails(setDoc(doc(empA, 'shops', B, 'products', 'x'), { name: 'x', price: 1 })));
    await check('1.6 أدمن أ يعدّل منتج أ', () => assertSucceeds(updateDoc(doc(adminA, 'shops', A, 'products', 'pa1'), { price: 12 })));
    await check('1.7 أدمن أ لا يعدّل منتج ب', () => assertFails(updateDoc(doc(adminA, 'shops', B, 'products', 'pb1'), { price: 1 })));
    await check('1.8 أدمن أ لا يقرأ زبون ب', () => assertFails(getDoc(doc(adminA, 'shops', B, 'customers', 'cb1'))));
    await check('1.9 غريب لا يقرأ محل أ', () => assertFails(getDoc(doc(stranger, 'shops', A, 'products', 'pa1'))));
    await check('1.10 موظف أ لا يكتب منتج (مش أدمن)', () => assertFails(updateDoc(doc(empA, 'shops', A, 'products', 'pa1'), { price: 1 })));

    console.log('\n=== 2) خصوصية الموظفين ===');
    await check('2.1 صاحب ب لا يقرأ users/emp_a', () => assertFails(getDoc(doc(ownerB, 'users', 'emp_a'))));
    await check('2.2 أدمن أ لا يقرأ users/emp_a (القائمة من members)', () => assertFails(getDoc(doc(adminA, 'users', 'emp_a'))));
    await check('2.3 أدمن أ لا يقرأ كل users', () => assertFails(getDocs(collection(adminA, 'users'))));
    await check('2.4 أدمن أ يقرأ قائمة أعضاء أ', () => assertSucceeds(getDocs(collection(adminA, 'shops', A, 'members'))));
    await check('2.5 صاحب ب لا يقرأ أعضاء أ', () => assertFails(getDocs(collection(ownerB, 'shops', A, 'members'))));
    await check('2.6 موظف أ يقرأ زملاءه بمحل أ', () => assertSucceeds(getDocs(collection(empA, 'shops', A, 'members'))));
    await check('2.7 موظف معطّل لا يقرأ أعضاء أ', () => assertFails(getDocs(collection(empOff, 'shops', A, 'members'))));
    await check('2.8 موظف أ يقرأ ملفه users', () => assertSucceeds(getDoc(doc(empA, 'users', 'emp_a'))));

    console.log('\n=== 3) التصعيد بين المحلات ===');
    await check('3.1 صاحب ب لا يضيف لنفسه shops[A]', () => assertFails(updateDoc(doc(ownerB, 'users', 'owner_b'), { [`shops.${A}`]: 'admin' })));
    await check('3.2 … حتى مع addedShopId', () => assertFails(updateDoc(doc(ownerB, 'users', 'owner_b'), { [`shops.${A}`]: 'admin', addedShopId: A })));
    await check('3.3 صاحب ب لا ينشئ لنفسه عضوية بمحل أ', () => assertFails(setDoc(doc(ownerB, 'shops', A, 'members', 'owner_b'), { role: 'admin', isActive: true, permissions: FULL })));
    await check('3.4 صاحب ب لا يعدّل users/emp_a', () => assertFails(updateDoc(doc(ownerB, 'users', 'emp_a'), { [`shops.${B}`]: 'employee', shopsEditFor: B })));
    await check('3.5 صاحب ب لا يعدّل settings/app', () => assertFails(updateDoc(doc(ownerB, 'settings', 'app'), { androidUrl: 'https://evil' })));
    await check('3.6 صاحب ب لا ينشئ settings/platform', () => assertFails(setDoc(doc(ownerB, 'settings', 'platform'), { adminUids: ['owner_b'] })));
    await check('3.7 صاحب ب لا يقرأ وثيقة محل أ', () => assertFails(getDoc(doc(ownerB, 'shops', A))));
    await check('3.8 صاحب ب يقرأ وثيقة محله', () => assertSucceeds(getDoc(doc(ownerB, 'shops', B))));
    await check('3.9 صاحب ب لا يحذف عضوية موظف أ', () => assertFails(deleteDoc(doc(ownerB, 'shops', A, 'members', 'emp_a'))));

    // ... (group 4: self-edit; full group list in the README)

    console.log('\n=== 5) إدارة الموظفين ===');
    await check('5.1 أدمن أ ينشئ موظف (users + members بنفس الـ batch)', async () => {
      const b = writeBatch(adminA);
      b.set(doc(adminA, 'users', 'new_a'), { name: 'n', email: 'n@example.test', role: 'employee', isActive: true, shops: { [A]: 'employee' }, shopsEditFor: A });
      b.set(doc(adminA, 'shops', A, 'members', 'new_a'), { name: 'n', email: 'n@example.test', role: 'employee', isActive: true, permissions: SALES_ONLY });
      await assertSucceeds(b.commit());
    });
    await check('5.2 users بدون ملف عضوية مرفوض', () => assertFails(setDoc(doc(adminA, 'users', 'new_b'), { name: 'x', shops: { [A]: 'employee' }, shopsEditFor: A })));
    await check('5.3 دور users لا يطابق العضوية → مرفوض', async () => {
      const b = writeBatch(adminA);
      b.set(doc(adminA, 'users', 'new_c'), { name: 'x', shops: { [A]: 'admin' }, shopsEditFor: A });
      b.set(doc(adminA, 'shops', A, 'members', 'new_c'), { name: 'x', role: 'employee', isActive: true, permissions: SALES_ONLY });
      await assertFails(b.commit());
    });
    await check('5.4 أدمن أ ينشئ موظف لمحل ب → مرفوض', async () => {
      const b = writeBatch(adminA);
      b.set(doc(adminA, 'users', 'new_d'), { name: 'x', shops: { [B]: 'employee' }, shopsEditFor: B });
      b.set(doc(adminA, 'shops', B, 'members', 'new_d'), { name: 'x', role: 'employee', isActive: true, permissions: SALES_ONLY });
      await assertFails(b.commit());
    });
    await check('5.5 أدمن أ يعطّل موظفه', () => assertSucceeds(updateDoc(doc(adminA, 'shops', A, 'members', 'new_a'), { isActive: false })));
    await check('5.6 أدمن أ يرقّي موظفه (members + users.shops)', async () => {
      const b = writeBatch(adminA);
      b.update(doc(adminA, 'shops', A, 'members', 'new_a'), { role: 'admin', isActive: true });
      b.update(doc(adminA, 'users', 'new_a'), { [`shops.${A}`]: 'admin', shopsEditFor: A });
      await assertSucceeds(b.commit());
    });
    await check('5.7 أدمن أ لا يغيّر حقول users غير shops', () => assertFails(updateDoc(doc(adminA, 'users', 'emp_a'), { name: 'x', shopsEditFor: A })));
    await check('5.8 أدمن غير مالك لا يعدّل المالك', () => assertFails(updateDoc(doc(mgrA, 'shops', A, 'members', 'admin_a'), { isActive: false })));
    await check('5.9 أدمن غير مالك لا يحذف المالك', () => assertFails(deleteDoc(doc(mgrA, 'shops', A, 'members', 'admin_a'))));
    await check('5.10 أدمن غير مالك لا يشيل المالك من users.shops', () => assertFails(updateDoc(doc(mgrA, 'users', 'admin_a'), { [`shops.${A}`]: deleteField(), shopsEditFor: A })));
    await check('5.11 أدمن أ يزيل موظفه (حذف عضوية + مفتاح المحل)', async () => {
      const b = writeBatch(adminA);
      b.delete(doc(adminA, 'shops', A, 'members', 'new_a'));
      b.update(doc(adminA, 'users', 'new_a'), { [`shops.${A}`]: deleteField(), shopsEditFor: A });
      await assertSucceeds(b.commit());
    });
    await check('5.12 إزالة المفتاح بدون حذف العضوية مرفوضة', () => assertFails(updateDoc(doc(adminA, 'users', 'emp_a'), { [`shops.${A}`]: deleteField(), shopsEditFor: A })));
    await check('5.13 أدمن أ يضيف لنفسه محل ج يملكه + عضويته', async () => {
      const b = writeBatch(adminA);
      b.update(doc(adminA, 'users', 'admin_a'), { [`shops.${C}`]: 'admin', addedShopId: C });
      b.set(doc(adminA, 'shops', C, 'members', 'admin_a'), { name: 'a', role: 'admin', isActive: true, permissions: FULL });
      await assertSucceeds(b.commit());
    });


    // ... (group 6: disabled members and per-shop permissions)

    console.log('\n=== 7) إنشاء محل ===');
    await check('7.1 محل جديد بحالة active مرفوض (لازم trial)', () => assertFails(setDoc(doc(ownerB, 'shops', 'free_b'), { ...trialShop('owner_b'), status: 'active' })));
    await check('7.2 تجربة 60 يوم مرفوضة', () => assertFails(setDoc(doc(ownerB, 'shops', 'long_b'), trialShop('owner_b', 60))));
    await check('7.3 محل باسم مالك غيري مرفوض', () => assertFails(setDoc(doc(ownerB, 'shops', 'fake'), trialShop('admin_a'))));
    await check('7.4 محل تجربة + عضوية + فهرس (batch)', async () => {
      const b = writeBatch(ownerB);
      b.set(doc(ownerB, 'shops', 'b2'), trialShop('owner_b'));
      b.set(doc(ownerB, 'shops', 'b2', 'settings', 'app'), { initialized: true });
      b.set(doc(ownerB, 'shops', 'b2', 'members', 'owner_b'), { name: 'b', role: 'admin', isActive: true, permissions: FULL });
      b.set(doc(ownerB, 'users', 'owner_b'), { shops: { [B]: 'admin', b2: 'admin' }, addedShopId: 'b2' }, { merge: true });
      await assertSucceeds(b.commit());
    });
    await check('7.5 مستخدم جديد يسجّل أول محل', async () => {
      const newbie = as('newbie');
      const b = writeBatch(newbie);
      b.set(doc(newbie, 'shops', 'nb'), trialShop('newbie'));
      b.set(doc(newbie, 'shops', 'nb', 'members', 'newbie'), { name: 'n', role: 'admin', isActive: true, permissions: FULL });
      b.set(doc(newbie, 'users', 'newbie'), { name: 'n', email: 'nb@example.test', role: 'admin', isActive: true, shops: { nb: 'admin' }, addedShopId: 'nb' }, { merge: true });
      await assertSucceeds(b.commit());
    });

    // ... (group 8: staff privacy inside a shop; group 9: supplier debts)
  } finally {
    await env.cleanup();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== Result: ${results.length - failed.length}/${results.length} passed ===\n`);
  if (failed.length) process.exitCode = 1;
}

run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
