// Mahali — lib/services/sales_service.dart (excerpt): POS sale with cash / app / debt.
// Copied from the real project. Trimmed: read queries, update(), and the cache-first lookup helper.

import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:mahali/core/sync/write_op.dart';
import 'package:mahali/models/customer_transaction_model.dart';
import 'package:mahali/models/sale_model.dart';
import 'package:mahali/services/activity_log_service.dart';

/// كل دوال الكتابة هنا **ترجع فوراً** بعد ما تنكتب العملية في الكاش المحلي.
/// `WriteOp.committed` يكتمل لما السيرفر يأكد — لا تنتظره في الواجهة.
class SalesService {
  SalesService({FirebaseFirestore? db})
    : _db = db ?? FirebaseFirestore.instance {
    _logs = ActivityLogService(db: _db);
  }

  static const _collection = 'sales';
  final FirebaseFirestore _db;
  late final ActivityLogService _logs;

  CollectionReference<Map<String, dynamic>> get _col =>
      _db.collection(_collection);

  CollectionReference<Map<String, dynamic>> get _txCol =>
      _db.collection('customerTransactions');

  static List<SaleModel> _parse(QuerySnapshot<Map<String, dynamic>> s) => s.docs
      .map((d) => SaleModel.fromMap(d.id, d.data()))
      .where((sale) => !sale.isDeleted)
      .toList();
  // ... (watchSince / fetchRange / getById removed)

  static void _validate(SaleModel sale) {
    if (!(sale.amount > 0) || sale.amount.isInfinite) {
      throw Exception('المبلغ يجب أن يكون أكبر من صفر');
    }
    if (sale.paymentType == PaymentType.debt &&
        (sale.customerId == null || sale.customerId!.isEmpty)) {
      throw Exception('البيع بالدين يحتاج زبوناً مسجلاً');
    }
  }

  WriteOp create({
    required SaleModel sale,
    required String userId,
    required String userName,
  }) {
    _validate(sale);
    final doc = _col.doc();
    final now = DateTime.now();
    final created = SaleModel(
      id: doc.id,
      customerName: sale.customerName,
      customerId: sale.customerId,
      amount: sale.amount,
      items: sale.items,
      paymentType: sale.paymentType,
      paymentMethodId: sale.paymentMethodId,
      note: sale.note,
      createdBy: userId,
      createdByName: userName,
      createdAt: now,
    );

    // WriteBatch: كله أو لا شيء، ويُطبَّق على الكاش فوراً حتى أوفلاين.
    final batch = _db.batch();
    batch.set(doc, {
      ...created.toMap(),
      'serverCreatedAt': FieldValue.serverTimestamp(),
    });

    if (sale.paymentType == PaymentType.debt) {
      batch.update(_db.collection('customers').doc(sale.customerId), {
        'balance': FieldValue.increment(-sale.amount),
      });
      final txRef = _txCol.doc();
      batch.set(txRef, {
        ...CustomerTransactionModel(
          id: txRef.id,
          customerId: sale.customerId!,
          type: TransactionType.sale,
          amount: sale.amount,
          note: sale.note,
          saleId: doc.id,
          createdBy: userId,
          createdByName: userName,
          createdAt: now,
        ).toMap(),
        'serverCreatedAt': FieldValue.serverTimestamp(),
      });
    }

    final committed = batch.commit();

    unawaited(
      _logs.log(
        userId: userId,
        userName: userName,
        action: 'created_sale',
        targetId: doc.id,
        targetType: 'sale',
        details: created.toMap(),
      ),
    );
    return WriteOp(doc.id, committed);
  }

  // ... (update() removed)

  /// حذف ناعم + إرجاع رصيد الزبون + إلغاء حركة الدين — كله في batch واحد.
  /// قبل: الحذف والإلغاء كانا عمليتين منفصلتين، وفشل الثانية كان يُبلع بصمت
  /// فيبقى الدين ظاهراً في كشف الحساب.
  Future<WriteOp> softDelete({
    required SaleModel sale,
    required String userId,
    required String userName,
  }) async {
    final isDebt =
        sale.paymentType == PaymentType.debt && sale.customerId != null;
    final txRefs = isDebt
        ? await _liveTxRefsForSale(sale.id)
        : const <DocumentReference<Map<String, dynamic>>>[];

    final now = Timestamp.now();
    final batch = _db.batch();
    batch.update(_col.doc(sale.id), {
      'isDeleted': true,
      'deletedBy': userId,
      'deletedAt': now,
    });
    if (isDebt) {
      batch.update(_db.collection('customers').doc(sale.customerId), {
        'balance': FieldValue.increment(sale.amount),
      });
    }
    for (final ref in txRefs) {
      batch.update(ref, {
        'isDeleted': true,
        'cancelledBy': userId,
        'cancelledAt': now,
      });
    }
    final committed = batch.commit();

    unawaited(
      _logs.log(
        userId: userId,
        userName: userName,
        action: 'deleted_sale',
        targetId: sale.id,
        targetType: 'sale',
        details: sale.toMap(),
      ),
    );
    return WriteOp(sale.id, committed);
  }

  // ... (_liveTxRefsForSale(): finds the sale's debt transactions, cache first, then server with a 5 s timeout)
}
