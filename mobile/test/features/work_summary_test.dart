// Resumen del proyecto como `.work-overview` de la web (P07).
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genwork_mobile/core/theme/app_theme.dart';
import 'package:genwork_mobile/core/theme/app_text_styles.dart';
import 'package:genwork_mobile/shared/widgets/dashed_border.dart';
import 'package:genwork_mobile/core/theme/gen_colors.dart';
import 'package:genwork_mobile/data/models/work.dart';
import 'package:genwork_mobile/features/works/work_summary.dart';
import 'package:intl/date_symbol_data_local.dart';

WorkDetail _work() => WorkDetail.fromJson({
  'id': 'w',
  'name': 'Cartelería del local',
  'code': 'CARTELERIA_001',
  'status': 'ACTIVE',
  'access': 'operate',
  'dueDate': '2026-10-29T00:00:00.000Z',
  'groupName': 'QA produccion',
});

void main() {
  setUpAll(() => initializeDateFormatting('es'));

  for (final (width, scale) in [(800.0, 1.0), (320.0, 1.0), (320.0, 2.0)]) {
    testWidgets('la urgencia no se parte a $width dp con texto x$scale', (
      t,
    ) async {
      t.view.physicalSize = Size(width, 2400);
      t.view.devicePixelRatio = 1;
      addTearDown(t.view.reset);
      await t.pumpWidget(
        MaterialApp(
          theme: AppTheme.light(),
          home: MediaQuery(
            data: MediaQueryData(
              size: Size(width, 2400),
              textScaler: TextScaler.linear(scale),
            ),
            child: Scaffold(
              body: SingleChildScrollView(
                child: WorkSummaryPanel(
                  work: _work(),
                  now: DateTime(2026, 10, 29),
                  onPickDue: () {},
                  onClearDue: () {},
                ),
              ),
            ),
          ),
        ),
      );
      expect(t.takeException(), isNull);
      final urgency = find.text('Vence hoy');
      final date = find.byKey(const ValueKey('work_due_pick'));
      // Un solo renglón: tan alta como la fecha, que nunca se parte.
      expect(t.getSize(urgency).height, lessThan(t.getSize(date).height));
      if (width == 800) {
        // Entra al lado: contra el borde derecho de la card.
        expect(t.getCenter(urgency).dy, closeTo(t.getCenter(date).dy, 1));
        expect(
          t.getTopRight(find.byType(WorkSummaryPanel)).dx -
              t.getTopRight(urgency).dx,
          lessThan(24),
        );
      }
    });
  }

  testWidgets('fecha límite debajo del avance, con urgencia, ✕ y etiquetas', (
    t,
  ) async {
    t.view.physicalSize = const Size(390, 1200);
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.reset);
    var picked = 0, cleared = 0, labels = 0;
    await t.pumpWidget(
      MaterialApp(
        theme: AppTheme.light(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: WorkSummaryPanel(
              work: _work(),
              now: DateTime(2026, 10, 26),
              onPickDue: () => picked++,
              onClearDue: () => cleared++,
              onEditLabels: () => labels++,
            ),
          ),
        ),
      ),
    );
    expect(
      t.getTopLeft(find.text('FECHA LÍMITE')).dy,
      greaterThan(t.getTopLeft(find.text('AVANCE')).dy),
      reason: 'como la web, la fecha va debajo del avance',
    );
    expect(find.text('29/10/2026'), findsOneWidget);
    // P07: la fecha en mono, sin borde punteado, y la urgencia a la derecha.
    expect(
      t.widget<Text>(find.text('29/10/2026')).style?.fontFamily,
      AppTextStyles.technical.fontFamily,
    );
    expect(find.byType(DashedBorder), findsNothing);
    expect(
      t.getTopRight(find.text('3 días restantes')).dx,
      greaterThan(
        t.getTopRight(find.byKey(const ValueKey('work_due_pick'))).dx,
      ),
    );
    final urgency = t.widget<Text>(find.text('3 días restantes'));
    expect(urgency.style?.color, GenColors.light.warningText);
    await t.tap(find.byKey(const ValueKey('work_due_pick')));
    await t.tap(find.byKey(const ValueKey('work_due_clear')));
    await t.tap(find.byKey(const ValueKey('work_labels_edit')));
    expect((picked, cleared, labels), (1, 1, 1));
    // P07-M2: una sola card blanca, secciones separadas por divisores y sin
    // bloques de relleno de campo.
    final panel = find.byType(WorkSummaryPanel);
    expect(
      find.descendant(of: panel, matching: find.byType(Divider)),
      findsNWidgets(4),
    );
    final c = GenColors.light;
    expect(
      t
          .widgetList<Container>(
            find.descendant(of: panel, matching: find.byType(Container)),
          )
          .where(
            (box) =>
                box.color == c.field ||
                (box.decoration as BoxDecoration?)?.color == c.field,
          ),
      isEmpty,
    );
    // Copiar el código es un ícono, no un botón con borde.
    expect(
      find.descendant(of: panel, matching: find.byType(OutlinedButton)),
      findsNothing,
    );
  });
}
