// Mahali — lib/services/app_update_service.dart (copied) + the decision part of lib/widgets/update_gate.dart (trimmed).

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';

/// سياسة النسخ من settings/app (يعدّلها المدير من Console أو سكربت النشر).
///
/// {
///   minBuild: 3,          // أقل من هيك = تحديث إجباري (شاشة حاجبة)
///   latestBuild: 4,       // أقل من هيك = تنبيه اختياري
///   androidUrl: "...",    // رابط APK أو Play
///   iosUrl: "...",        // TestFlight / App Store
///   windowsUrl: "...",    // رابط ملف التثبيت
///   notes: "شو الجديد"
/// }
class AppVersionPolicy {
  final int minBuild;
  final int latestBuild;
  final String? androidUrl;
  final String? iosUrl;
  final String? windowsUrl;
  final String? notes;

  const AppVersionPolicy({
    this.minBuild = 0,
    this.latestBuild = 0,
    this.androidUrl,
    this.iosUrl,
    this.windowsUrl,
    this.notes,
  });

  static const none = AppVersionPolicy();

  factory AppVersionPolicy.fromMap(Map<String, dynamic>? m) {
    if (m == null) return none;
    String? s(String k) {
      final v = m[k];
      return v is String && v.trim().isNotEmpty ? v.trim() : null;
    }

    final min = (m['minBuild'] as num?)?.toInt() ?? 0;
    final latest = (m['latestBuild'] as num?)?.toInt() ?? 0;
    return AppVersionPolicy(
      minBuild: min,
      // latest لا يكون أقل من min (خطأ إدخال شائع)
      latestBuild: latest < min ? min : latest,
      androidUrl: s('androidUrl'),
      iosUrl: s('iosUrl'),
      windowsUrl: s('windowsUrl'),
      notes: s('notes'),
    );
  }

  /// رابط التحديث للمنصة الحالية. الويب: null (التحديث = إعادة تحميل الصفحة).
  String? urlFor(TargetPlatform platform, {required bool isWeb}) {
    if (isWeb) return null;
    switch (platform) {
      case TargetPlatform.android:
        return androidUrl;
      case TargetPlatform.iOS:
        return iosUrl;
      case TargetPlatform.windows:
        return windowsUrl;
      default:
        return null;
    }
  }
}

enum UpdateState { upToDate, optional, required }

/// منطق القرار — دالة صافية حتى تنختبر بسهولة.
///
/// قواعد مقصودة:
/// - [currentBuild] غير معروف (0 أو سالب) → لا نحجب أبداً (أفضل من قفل الدكان بالغلط).
/// - السياسة فاضية (الوثيقة غير موجودة أو أوفلاين بدون كاش) → محدّث.
UpdateState evaluateUpdate(int currentBuild, AppVersionPolicy policy) {
  if (currentBuild <= 0) return UpdateState.upToDate;
  if (policy.minBuild > 0 && currentBuild < policy.minBuild) {
    return UpdateState.required;
  }
  if (policy.latestBuild > 0 && currentBuild < policy.latestBuild) {
    return UpdateState.optional;
  }
  return UpdateState.upToDate;
}

class AppUpdateService {
  AppUpdateService({FirebaseFirestore? db})
    : _db = db ?? FirebaseFirestore.instance;

  final FirebaseFirestore _db;

  /// حيّ: إذا المدير رفع minBuild، كل الأجهزة المفتوحة تعرف فوراً.
  /// أوفلاين: آخر نسخة بالكاش؛ وإذا ما في كاش → [AppVersionPolicy.none].
  Stream<AppVersionPolicy> watchPolicy() => _db
      .collection('settings')
      .doc('app')
      .snapshots()
      .map((s) => AppVersionPolicy.fromMap(s.data()))
      .handleError((Object e) => debugPrint('version policy: $e'));
}

// ─── update_gate.dart (excerpt: the decision in build(); widgets and animations removed) ───

/// يلفّ التطبيق كله (فوق Navigator) ويقرّر:
/// - تحديث إجباري → شاشة حاجبة فيها زر التحديث فقط.
/// - تحديث اختياري → شريط صغير أسفل الشاشة يمكن إخفاؤه لهذه الجلسة.
///
/// لماذا إجباري؟ بعد تغيير قواعد Firestore أو إصلاح خطأ يمس الأرقام،
/// النسخ القديمة على جوالات الموظفين هي أكبر خطر — هذا هو «المفتاح» لإيقافها.
class _UpdateGateState extends State<UpdateGate> {
  // ... _policy comes from AppUpdateService.watchPolicy(); _build from PackageInfo.

  @override
  Widget build(BuildContext context) {
    final state = evaluateUpdate(_build, _policy);
    final hasUrl =
        kIsWeb || _policy.urlFor(defaultTargetPlatform, isWeb: false) != null;

    if (state == UpdateState.required) {
      return _RequiredUpdatePage(/* full-screen: only an "update now" button */);
    }

    final showOptional = state == UpdateState.optional && !_dismissedOptional;
    return Stack(
      children: [
        widget.child,
        // ... dismissible "update available" banner, shown when showOptional
      ],
    );
  }
}
