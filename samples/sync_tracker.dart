// Mahali — lib/core/sync/write_op.dart + sync_tracker.dart. From the earlier single-shop codebase (v1.2.0), not the multi-tenant version.

/// نتيجة عملية كتابة على Firestore.
///
/// [id] متاح فوراً (المستند انكتب في الكاش المحلي).
/// [committed] يكتمل فقط لما السيرفر يأكد — أوفلاين قد يتأخر ساعات،
/// لذلك الواجهة **لا تنتظره**؛ تسلّمه لـ SyncTracker ليتابعه.
class WriteOp {
  final String id;
  final Future<void> committed;

  const WriteOp(this.id, this.committed);
}

// ─── sync_tracker.dart ───
import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';
import 'package:mahali/core/sync/session_registry.dart';

/// عملية رفضها السيرفر بعد ما انحفظت محلياً.
class SyncFailure {
  final String label;
  final String message;
  final DateTime at;

  const SyncFailure(this.label, this.message, this.at);
}

/// يتابع الكتابات اللي لسا ما وصلت السيرفر + حالة الاتصال.
///
/// لماذا؟ على الجوال، `await batch.commit()` لا يكتمل أوفلاين حتى يرجع النت،
/// فكانت الشاشة تعلّق. الآن الخدمات ترجع فوراً، وهذا الكلاس:
/// 1) يعدّ العمليات المعلّقة ليعرضها شريط المزامنة.
/// 2) يلتقط رفض السيرفر (صلاحيات/حساب معطّل) بدل ما يضيع بصمت.
/// 3) يعرف إذا الجهاز أوفلاين من بيانات Firestore الوصفية.
class SyncTracker extends ChangeNotifier implements SessionResettable {
  SyncTracker._({bool register = true}) {
    if (register) SessionRegistry.register(this);
  }

  static final SyncTracker instance = SyncTracker._();

  @visibleForTesting
  factory SyncTracker.forTest() => SyncTracker._(register: false);

  /// لا نعرض «جاري الرفع» إلا إذا تأخر — حتى ما يرمش الشريط مع كل بيع أونلاين.
  static const Duration pendingGrace = Duration(seconds: 2);

  /// لا نعلن «أوفلاين» إلا إذا استمر — أول لقطة عند الإقلاع دائماً من الكاش.
  static const Duration offlineGrace = Duration(seconds: 3);

  static const int _maxFailures = 20;

  int _pending = 0;
  DateTime? _pendingSince;
  Timer? _graceTimer;
  bool? _offline;
  Timer? _offlineTimer;
  final List<SyncFailure> _failures = <SyncFailure>[];
  StreamSubscription<DocumentSnapshot<Map<String, dynamic>>>? _probe;

  int get pending => _pending;
  bool get hasPending => _pending > 0;
  bool get isOffline => _offline == true;
  List<SyncFailure> get failures => List.unmodifiable(_failures);

  bool get showPending =>
      _pending > 0 &&
      _pendingSince != null &&
      DateTime.now().difference(_pendingSince!) >= pendingGrace;

  /// يتابع عملية كتابة. يرجع Future لا يرمي أبداً (الأخطاء تُسجَّل في [failures]).
  Future<void> track(Future<void> committed, String label) {
    _pending++;
    _pendingSince ??= DateTime.now();
    _graceTimer ??= Timer(pendingGrace + const Duration(milliseconds: 50), () {
      _graceTimer = null;
      notifyListeners();
    });
    notifyListeners();

    return committed
        .then<void>(
          (_) {},
          onError: (Object e, StackTrace st) {
            debugPrint('sync failed [$label]: $e');
            _failures.add(SyncFailure(label, describeError(e), DateTime.now()));
            while (_failures.length > _maxFailures) {
              _failures.removeAt(0);
            }
          },
        )
        .whenComplete(() {
          _pending = _pending > 0 ? _pending - 1 : 0;
          if (_pending == 0) {
            _pendingSince = null;
            _graceTimer?.cancel();
            _graceTimer = null;
          }
          notifyListeners();
        });
  }

  /// كتابات بقيت في طابور Firestore من تشغيل سابق للتطبيق.
  void trackPreviousSession(FirebaseFirestore db) {
    try {
      track(db.waitForPendingWrites(), 'عمليات محفوظة من جلسة سابقة');
    } catch (e) {
      debugPrint('waitForPendingWrites unavailable: $e');
    }
  }

  /// يراقب وثيقة صغيرة لمعرفة الاتصال بالسيرفر (isFromCache).
  void startProbe(FirebaseFirestore db) {
    if (_probe != null) return;
    _probe = db
        .collection('settings')
        .doc('shop')
        .snapshots(includeMetadataChanges: true)
        .listen(
          (snap) => reportFromCache(snap.metadata.isFromCache),
          onError: (Object e) => debugPrint('connectivity probe: $e'),
        );
  }

  @visibleForTesting
  void reportFromCache(bool fromCache) {
    if (!fromCache) {
      _offlineTimer?.cancel();
      _offlineTimer = null;
      if (_offline != false) {
        _offline = false;
        notifyListeners();
      }
      return;
    }
    if (_offline == true || _offlineTimer != null) return;
    _offlineTimer = Timer(offlineGrace, () {
      _offlineTimer = null;
      _offline = true;
      notifyListeners();
    });
  }

  void clearFailures() {
    if (_failures.isEmpty) return;
    _failures.clear();
    notifyListeners();
  }

  static String describeError(Object e) {
    if (e is FirebaseException) {
      switch (e.code) {
        case 'permission-denied':
          return 'رفضها السيرفر — الصلاحيات لا تسمح أو الحساب معطّل';
        case 'not-found':
          return 'السجل غير موجود على السيرفر';
        case 'failed-precondition':
          return 'تعارض في البيانات — حدّث الشاشة وحاول مرة أخرى';
        case 'unavailable':
          return 'السيرفر غير متاح حالياً';
        case 'unauthenticated':
          return 'انتهت الجلسة — سجّل الدخول من جديد';
        default:
          return e.message ?? e.code;
      }
    }
    return e.toString().replaceAll('Exception: ', '');
  }

  /// عند الخروج: نوقف المراقبة ونمسح الأخطاء.
  /// لا نصفّر عدّاد المعلّق — الكتابات تكمل في الخلفية حتى بعد الخروج.
  @override
  void resetSession() {
    _probe?.cancel();
    _probe = null;
    _offlineTimer?.cancel();
    _offlineTimer = null;
    _offline = null;
    _failures.clear();
    notifyListeners();
  }
}
