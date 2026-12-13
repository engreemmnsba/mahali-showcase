// Mahali — lib/core/utils/amount_parser.dart. From the earlier single-shop codebase (v1.2.0), not the multi-tenant version.

import 'package:mahali/core/utils/digits.dart';

/// تحويل نص المبلغ (عربي/فارسي/إنجليزي) إلى رقم.
///
/// - «٥» و «5» → 5
/// - «12,5» أو «12٫5» → 12.5 (فاصلة عشرية: خانة أو خانتين بعدها)
/// - «1,000» أو «1٬000» → 1000 (فاصل آلاف: 3 خانات بعدها)
/// - يقرّب لأقرب قرشين (0.01)
/// - يرجع null للنص الفارغ أو غير الصالح. الموجب/السالب يفحصه المستدعي.
double? parseAmount(String? raw) {
  if (raw == null) return null;
  var s = normalizeDigits(raw.trim())
      .replaceAll('٫', '.')
      .replaceAll('٬', ',')
      .replaceAll(' ', '')
      .replaceAll('\u00A0', '');
  if (s.isEmpty) return null;

  if (s.contains(',')) {
    final parts = s.split(',');
    final looksDecimal =
        parts.length == 2 &&
        !s.contains('.') &&
        parts[1].isNotEmpty &&
        parts[1].length <= 2;
    s = looksDecimal ? '${parts[0]}.${parts[1]}' : s.replaceAll(',', '');
  }

  final v = double.tryParse(s);
  if (v == null || v.isNaN || v.isInfinite) return null;
  return (v * 100).roundToDouble() / 100;
}
