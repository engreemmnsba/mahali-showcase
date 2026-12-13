// Mahali — lib/core/firestore/windowed_collection.dart (copied from the real project).

import 'dart:async';

import 'package:flutter/foundation.dart';

class _Chunk<T> {
  final DateTime from;
  final DateTime to;
  final List<T> items;

  _Chunk(this.from, this.to, this.items);

  bool covers(DateTime f, DateTime t) => !f.isBefore(from) && !t.isAfter(to);
}

/// مجموعة مرتبة بالتاريخ تُحمَّل حسب الفترة المطلوبة بدل `limit(400)`.
///
/// - **نافذة حيّة** (listener): من [liveFrom] حتى الآن. تتوسّع تلقائياً للخلف
///   إذا طلبت شاشة فترة أطول (أسبوع → شهر → 90 يوم). لا تنكمش خلال الجلسة.
/// - **قطع قديمة** (get مرة واحدة): ليوم قديم بالكامل قبل النافذة
///   (مثلاً المستخدم اختار تاريخ من شهرين). ما بنوسّع النافذة الحيّة كلها لأجل يوم واحد.
///
/// [itemsIn] متزامنة وآمنة للاستدعاء داخل build: إذا الفترة غير محمّلة
/// ترجع المتوفر وتجدول التحميل، ثم [onChanged] تعيد البناء.
class WindowedCollection<T> {
  WindowedCollection({
    required this.watchSince,
    required this.fetchRange,
    required this.dateOf,
    required this.onChanged,
    required this.onError,
    this.maxChunks = 8,
    this.retryAfter = const Duration(seconds: 30),
  });

  final Stream<List<T>> Function(DateTime from) watchSince;
  final Future<List<T>> Function(DateTime from, DateTime to) fetchRange;
  final DateTime Function(T item) dateOf;
  final VoidCallback onChanged;
  final void Function(Object error) onError;
  final int maxChunks;
  final Duration retryAfter;

  DateTime? _liveFrom;
  List<T> _live = <T>[];
  StreamSubscription<List<T>>? _sub;
  final List<_Chunk<T>> _chunks = <_Chunk<T>>[];
  final Set<String> _fetching = <String>{};
  final Map<String, DateTime> _failedAt = <String, DateTime>{};
  DateTime? _pendingExpand;
  bool _hasLiveData = false;
  int _generation = 0;

  DateTime? get liveFrom => _liveFrom;
  List<T> get liveItems => _live;
  bool get isStarted => _liveFrom != null;
  bool get isFetching => _fetching.isNotEmpty;

  /// وصلت أول لقطة من النافذة الحيّة الحالية (من الكاش أو السيرفر).
  bool get hasLiveData => _hasLiveData;

  /// للواجهة: شريط تحميل رفيع بدل شاشة فاضية توحي إنه ما في بيانات.
  bool get isLoading => isStarted && (!_hasLiveData || isFetching);

  /// يضمن أن النافذة الحيّة تبدأ من [from] أو قبل.
  void ensureLive(DateTime from) {
    final current = _liveFrom;
    if (current != null && !from.isBefore(current)) return;
    _bind(from);
  }

  void _bind(DateTime from) {
    _sub?.cancel();
    _liveFrom = from;
    _hasLiveData = false;
    final gen = _generation;
    _sub = watchSince(from).listen(
      (items) {
        if (gen != _generation) return;
        _live = items;
        _hasLiveData = true;
        onChanged();
      },
      onError: (Object e) {
        if (gen != _generation) return;
        onError(e);
      },
    );
  }

  /// العناصر في [from, to). لا تستدعي [onChanged] بشكل متزامن أبداً.
  List<T> itemsIn(DateTime from, DateTime to) {
    final lf = _liveFrom;
    if (lf == null) return <T>[];

    if (!from.isBefore(lf)) return _filter(_live, from, to);

    // الفترة تتقاطع مع النافذة الحيّة → نوسّع النافذة (أسبوع/شهر/90 يوم)
    if (to.isAfter(lf)) {
      _scheduleExpand(from);
      return _filter(_live, from, to);
    }

    // الفترة كلها قبل النافذة → قطعة قديمة
    for (final c in _chunks) {
      if (c.covers(from, to)) return _filter(c.items, from, to);
    }
    _scheduleFetch(from, to);
    return <T>[];
  }

  /// بعد حذف/تعديل عملية قديمة: القطع القديمة ما فيها listener، نعيد جلبها.
  void invalidateChunks() {
    if (_chunks.isEmpty) return;
    _chunks.clear();
    onChanged();
  }

  void reset() {
    _generation++;
    _sub?.cancel();
    _sub = null;
    _liveFrom = null;
    _live = <T>[];
    _hasLiveData = false;
    _chunks.clear();
    _fetching.clear();
    _failedAt.clear();
    _pendingExpand = null;
  }

  void dispose() => reset();

  List<T> _filter(List<T> items, DateTime from, DateTime to) =>
      items.where((x) {
        final d = dateOf(x);
        return !d.isBefore(from) && d.isBefore(to);
      }).toList();

  void _scheduleExpand(DateTime from) {
    final pending = _pendingExpand;
    if (pending != null) {
      if (from.isBefore(pending)) _pendingExpand = from;
      return;
    }
    _pendingExpand = from;
    final gen = _generation;
    scheduleMicrotask(() {
      final target = _pendingExpand;
      _pendingExpand = null;
      if (gen != _generation || target == null) return;
      ensureLive(target);
    });
  }

  void _scheduleFetch(DateTime from, DateTime to) {
    final key = '${from.millisecondsSinceEpoch}-${to.millisecondsSinceEpoch}';
    if (_fetching.contains(key)) return;
    final failed = _failedAt[key];
    if (failed != null && DateTime.now().difference(failed) < retryAfter)
      return;

    _fetching.add(key);
    final gen = _generation;
    fetchRange(from, to)
        .then<void>(
          (items) {
            if (gen != _generation) return;
            _failedAt.remove(key);
            _chunks.add(_Chunk<T>(from, to, items));
            while (_chunks.length > maxChunks) {
              _chunks.removeAt(0);
            }
            onChanged();
          },
          onError: (Object e) {
            if (gen != _generation) return;
            _failedAt[key] = DateTime.now();
            onError(e);
          },
        )
        .whenComplete(() => _fetching.remove(key));
  }
}
