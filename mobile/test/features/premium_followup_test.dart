// Seguimiento de la comparación con los bocetos (spec 066, tarea 3): lo que
// difería del boceto en piezas compartidas y en el tablero.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genwork_mobile/core/theme/app_geometry.dart';
import 'package:genwork_mobile/core/theme/app_theme.dart';
import 'package:genwork_mobile/core/theme/gen_colors.dart';
import 'package:genwork_mobile/data/models/board.dart';
import 'package:genwork_mobile/features/board/board_screen.dart';
import 'package:genwork_mobile/shared/widgets/gen_section_header.dart';
import 'package:genwork_mobile/shared/widgets/settings_rows.dart';
import 'package:genwork_mobile/shared/widgets/state_views.dart';

Widget _host(Widget child) => MaterialApp(
  theme: AppTheme.light(),
  home: Scaffold(body: SizedBox(width: 390, child: child)),
);

BoardTask _task({
  required String status,
  String color = '#3b5bfa',
  int children = 0,
}) => BoardTask.fromJson({
  'id': 't',
  'text': 'Tarea',
  'parentId': null,
  'parentText': null,
  'workName': 'Proyecto',
  'objectiveTitle': 'Objetivo',
  'status': {'id': 's', 'name': status, 'color': color, 'isFinal': false},
  'subtaskCount': children,
  'subtaskDone': 0,
});

void main() {
  group('anillo del tablero (P10-M3)', () {
    const c = GenColors.light;

    test('pendiente es neutro aunque el estado tenga color de marca', () {
      expect(boardRingColor(_task(status: 'Pendiente'), c), c.control);
    });

    test('en curso va en la marca, también una tarea con subtareas', () {
      expect(boardRingColor(_task(status: 'En curso'), c), c.brand);
      expect(
        boardRingColor(_task(status: 'Pendiente', children: 2), c),
        c.brand,
      );
    });

    test('un estado propio conserva su color', () {
      expect(
        boardRingColor(_task(status: 'Revisión', color: '#ff0000'), c),
        const Color(0xFFFF0000),
      );
    });
  });

  testWidgets('la miga no suma aire arriba de su área táctil', (t) async {
    await t.pumpWidget(
      _host(
        Column(
          children: [
            const GenSectionHeader(key: ValueKey('sin'), title: 'A'),
            GenSectionHeader(
              key: const ValueKey('con'),
              title: 'B',
              breadcrumb: const SizedBox(key: ValueKey('miga'), height: 48),
            ),
          ],
        ),
      ),
    );
    expect(
      t.getTopLeft(find.byKey(const ValueKey('miga'))).dy -
          t.getTopLeft(find.byKey(const ValueKey('con'))).dy,
      AppSpacing.xxs,
    );
    expect(
      t.getTopLeft(find.text('A')).dy -
          t.getTopLeft(find.byKey(const ValueKey('sin'))).dy,
      AppSpacing.md,
    );
  });

  testWidgets('fila de persona: rol debajo del correo y nombre entero (P14)', (
    t,
  ) async {
    await t.pumpWidget(
      _host(
        const SettingsRow(
          title: 'miembro de prueba',
          subtitle: 'miembro@test.local',
          leading: SizedBox.square(dimension: 32),
          actionTrailing: true,
          footer: Text('★ admin principal'),
          trailing: SizedBox.square(dimension: kMinInteractiveDimension),
        ),
      ),
    );
    expect(
      t.getTopLeft(find.text('★ admin principal')).dy,
      greaterThanOrEqualTo(t.getBottomLeft(find.text('miembro@test.local')).dy),
    );
    expect(
      t.getSize(find.text('miembro de prueba')).height,
      lessThan(32),
      reason: 'el nombre entra en una línea',
    );
  });

  testWidgets('EmptyView: acción rellena solo si se pide (P18)', (t) async {
    Future<Color?> background(bool filled) async {
      await t.pumpWidget(
        _host(
          EmptyView(
            icon: Icons.folder,
            title: 'T',
            message: 'M',
            actionLabel: 'Hacer',
            actionKey: const ValueKey('a'),
            filledAction: filled,
            onAction: () {},
          ),
        ),
      );
      return t
          .widget<Material>(
            find
                .descendant(
                  of: find.byKey(const ValueKey('a')),
                  matching: find.byType(Material),
                )
                .first,
          )
          .color;
    }

    expect(await background(true), GenColors.light.brand);
    expect(await background(false), isNot(GenColors.light.brand));
  });
}
