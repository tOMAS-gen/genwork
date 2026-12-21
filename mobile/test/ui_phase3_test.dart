import 'package:genwork_mobile/features/documents/document_screen.dart';
import 'rich_editor_fake.dart';
import 'dart:io';
import 'package:genwork_mobile/core/util/system_timezone.dart';
import 'dart:async';
import 'package:genwork_mobile/core/auth/session.dart';
import 'package:genwork_mobile/core/auth/session_controller.dart';
import 'package:genwork_mobile/data/models/app_user.dart';
import 'package:genwork_mobile/features/account/account_screen.dart';
import 'package:genwork_mobile/data/repositories/notes_repository.dart';
import 'dart:ui' as ui;
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';
import 'package:genwork_mobile/features/shell/home_shell.dart';
import 'package:genwork_mobile/core/router/routes.dart';
import 'package:genwork_mobile/features/shell/live_refresher.dart';
import 'package:genwork_mobile/features/tasks/task_actions.dart';
import 'package:genwork_mobile/features/account/more_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:genwork_mobile/core/theme/gen_colors.dart';
import 'package:genwork_mobile/core/theme/app_theme.dart';
import 'package:genwork_mobile/data/models/task.dart';
import 'package:genwork_mobile/data/models/work.dart';
import 'package:genwork_mobile/data/models/sector.dart';
import 'package:genwork_mobile/data/models/note.dart';
import 'package:genwork_mobile/data/models/reminder.dart';
import 'package:genwork_mobile/data/repositories/reminders_repository.dart';
import 'package:genwork_mobile/core/providers.dart';
import 'package:genwork_mobile/core/network/api_client.dart';
import 'package:genwork_mobile/features/my_day/my_day_screen.dart';
import 'package:genwork_mobile/features/my_day/my_day_providers.dart';
import 'package:genwork_mobile/features/works/work_summary.dart';
import 'package:genwork_mobile/shared/widgets/gen_tab_bar.dart';
import 'package:genwork_mobile/features/sectors/sector_summary.dart';
import 'package:genwork_mobile/shared/widgets/breadcrumb.dart';
import 'package:genwork_mobile/features/works/works_list_screen.dart';
import 'package:genwork_mobile/features/works/work_detail_screen.dart';
import 'package:genwork_mobile/features/works/works_providers.dart';
import 'package:genwork_mobile/features/sectors/sectors_list_screen.dart';
import 'package:genwork_mobile/features/sectors/sector_detail_screen.dart';
import 'package:genwork_mobile/features/sectors/sectors_providers.dart';
import 'package:genwork_mobile/features/notes/notes_list_screen.dart';
import 'package:genwork_mobile/features/notes/note_detail_screen.dart';
import 'package:genwork_mobile/features/notes/notes_providers.dart';
import 'package:genwork_mobile/features/reminders/reminders_screen.dart';
import 'package:genwork_mobile/features/reminders/reminder_form_screen.dart';
import 'package:genwork_mobile/features/reminders/reminders_providers.dart';
import 'package:genwork_mobile/features/tasks/task_detail_sheet.dart';
import 'package:genwork_mobile/shared/widgets/task_tile.dart';
import 'package:genwork_mobile/shared/widgets/state_views.dart';
import 'package:genwork_mobile/shared/widgets/brand_name.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:qr_flutter/qr_flutter.dart';
import 'package:genwork_mobile/core/servers/connect_payload.dart';
import 'package:genwork_mobile/features/settings/mobile_app_screen.dart';
import 'package:genwork_mobile/features/works/work_card.dart';
import 'task_status_menu.dart';

final _task = Task.fromJson({
  'id': 't1',
  'displayText': 'Preparar originales para impresión',
  'rawText': 'Preparar originales para impresión',
  'status': {
    'id': 'open',
    'name': 'En curso',
    'type': 'IN_PROGRESS',
    'color': '#3b5bfa',
  },
  'statusOptions': [
    {'id': 'open', 'name': 'En curso', 'type': 'IN_PROGRESS'},
    {'id': 'done', 'name': 'Terminada', 'type': 'FINAL'},
  ],
  'work': {'id': 'w1', 'name': 'Señalética · Local Mendoza'},
  'canToggle': true,
  'canManageMyDay': true,
});
final _works = [
  WorkSummary.fromJson({
    'id': 'w1',
    'name': 'Señalética · Local Mendoza',
    'groupName': 'Producción',
    'groupId': 'g-production',
    'isFavorite': true,
    'taskCounts': {'done': 4, 'total': 9},
    'stage': {'name': 'En producción', 'color': '#3b5bfa'},
  }),
  WorkSummary.fromJson({
    'id': 'w2',
    'name': 'Cartelería de recepción',
    'groupName': 'Diseño',
    'groupId': 'g-design',
    'taskCounts': {'done': 1, 'total': 3},
  }),
];
final _work = WorkDetail.fromJson({
  'id': 'w1',
  'name': 'Señalética · Local Mendoza',
  'code': 'GW-024',
  'access': 'operate',
  'canManageMyDay': true,
  'objectives': [
    {'id': 'o1', 'title': 'Preparación de originales'},
  ],
});
final _note = Note.fromJson({
  'id': 'n1',
  'title': 'Reunión de producción',
  'content': {
    'type': 'doc',
    'content': [
      {
        'type': 'paragraph',
        'content': [
          {
            'type': 'text',
            'text': 'Confirmar medidas antes de enviar a impresión.',
          },
        ],
      },
    ],
  },
});
final _sector = SectorSummary.fromJson({
  'id': 's1',
  'name': 'Impresión y terminaciones',
  'metrics': {'pending': 8, 'total': 12, 'done': 4},
});
final _board = SectorBoard.fromJson({
  'sector': {'id': 's1', 'name': 'Impresión'},
  'level': 'operate',
});

Future<void> _pump(
  WidgetTester tester,
  Widget screen, {
  bool dark = false,
  double scale = 1.5,
  bool shell = false,
  bool readOnly = false,
  TaskActions? actions,
  NotesRepository? notesRepository,
  List<WorkSummary>? works,
  SectorBoard? board,
  Size size = const Size(360, 800),
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final router = shell
      ? GoRouter(
          initialLocation: '/works',
          routes: [
            StatefulShellRoute.indexedStack(
              builder: (_, _, navigationShell) =>
                  HomeShell(navigationShell: navigationShell),
              branches: [
                for (final entry in <String, Widget>{
                  Routes.myDay: const MyDayScreen(),
                  '/works': const WorksListScreen(),
                  '/sectors': const SectorsListScreen(),
                  '/notes': const NotesListScreen(),
                  '/more': const MoreScreen(),
                }.entries)
                  StatefulShellBranch(
                    routes: [
                      GoRoute(
                        path: entry.key,
                        builder: (_, _) => entry.value,
                        routes: [
                          if (entry.key == Routes.more) ...[
                            GoRoute(
                              path: 'reminders',
                              builder: (_, _) => const RemindersScreen(),
                            ),
                            GoRoute(
                              path: 'account',
                              builder: (_, _) => const AccountScreen(),
                            ),
                          ],
                          if (entry.key == Routes.works)
                            GoRoute(
                              path: ':id',
                              builder: (_, state) => WorkDetailScreen(
                                workId: state.pathParameters['id']!,
                              ),
                            ),
                        ],
                      ),
                    ],
                  ),
              ],
            ),
          ],
        )
      : null;
  if (router != null) addTearDown(router.dispose);
  Widget builder(BuildContext context, Widget? child) => RepaintBoundary(
    key: const ValueKey('preview'),
    child: MediaQuery(
      data: MediaQuery.of(
        context,
      ).copyWith(textScaler: TextScaler.linear(scale), disableAnimations: true),
      child: child!,
    ),
  );
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        richEditorBuilderProvider.overrideWithValue(fakeRichEditor),
        sessionProvider.overrideWith(_TestSession.new),
        serverListProvider.overrideWithValue(const []),
        if (notesRepository != null)
          notesRepositoryProvider.overrideWithValue(notesRepository),
        liveRefresherProvider.overrideWith((ref) {}),
        if (actions != null) taskActionsProvider.overrideWithValue(actions),
        apiClientProvider.overrideWithValue(
          ApiClient(
            baseUrl: Uri.parse('https://test.invalid'),
            token: 'test',
            onUnauthorized: () {},
          ),
        ),
        myDayProvider.overrideWith((ref) async => [_task]),
        openReferencesProvider.overrideWith((ref) async => []),
        worksListProvider.overrideWith(
          (ref, archived) async => works ?? _works,
        ),
        workDetailProvider.overrideWith(
          (ref, id) async => readOnly
              ? WorkDetail.fromJson({'id': 'w1', 'name': 'Lectura'})
              : _work,
        ),
        groupsProvider.overrideWith((ref) async => []),
        sectorsProvider.overrideWith((ref) async => [_sector]),
        sectorBoardProvider.overrideWith((ref, q) async => board ?? _board),
        notesProvider.overrideWith((ref) async => [_note]),
        noteProvider.overrideWith((ref, id) async => _note),
        deliveriesProvider.overrideWith((ref) async => []),
        reminderTimezoneProvider.overrideWith(
          (ref) async => SystemTimezone('America/Argentina/Mendoza'),
        ),
        upcomingRemindersProvider.overrideWith(
          (ref) async => RemindersPage(
            reminders: [],
            occurrences: [
              ReminderOccurrence(
                reminderId: 'r1',
                date: DateTime(2026, 10, 12),
                title: 'Revisar entrega de señalética',
              ),
            ],
          ),
        ),
      ],
      child: router == null
          ? MaterialApp(
              theme: dark ? AppTheme.dark() : AppTheme.light(),
              locale: const Locale('es'),
              supportedLocales: const [Locale('es')],
              localizationsDelegates: GlobalMaterialLocalizations.delegates,
              builder: builder,
              home: screen,
            )
          : MaterialApp.router(
              theme: dark ? AppTheme.dark() : AppTheme.light(),
              locale: const Locale('es'),
              supportedLocales: const [Locale('es')],
              localizationsDelegates: GlobalMaterialLocalizations.delegates,
              builder: builder,
              routerConfig: router,
            ),
    ),
  );
  await tester.pumpAndSettle();
}

/// Desplaza la lista de proyectos hasta que [finder] sea visible (con las
/// estadísticas arriba, controles y cards quedan bajo el pliegue).
Future<void> _scrollWorks(WidgetTester tester, Finder finder) async {
  final list = find
      .descendant(
        of: find.byKey(const ValueKey('works_list')),
        matching: find.byType(Scrollable),
      )
      .first;
  await tester.scrollUntilVisible(finder.hitTestable(), 200, scrollable: list);
  await tester.pumpAndSettle();
}

void main() {
  setUpAll(() async {
    await initializeDateFormatting('es');
    final loader = FontLoader('Montserrat')
      ..addFont(rootBundle.load('assets/fonts/Montserrat.ttf'));
    await loader.load();
    await (FontLoader(
      'MaterialIcons',
    )..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf'))).load();
  });
  for (final dark in [false, true]) {
    testWidgets(
      'pantallas a 360 dp / 150 % sin overflow (${dark ? "oscuro" : "claro"})',
      (tester) async {
        for (final screen in <Widget>[
          const MyDayScreen(),
          const AccountScreen(),
          const MoreScreen(),
          const WorksListScreen(),
          const WorkDetailScreen(workId: 'w1'),
          const SectorsListScreen(),
          const SectorDetailScreen(sectorId: 's1'),
          const NotesListScreen(),
          const NoteDetailScreen(noteId: 'n1'),
          const RemindersScreen(),
          const ReminderFormScreen(),
          Scaffold(
            body: TaskDetailSheet(
              task: _task,
              canEdit: true,
              canManageMyDay: true,
              fromSector: false,
            ),
          ),
          const Scaffold(body: LoadingView()),
        ]) {
          await _pump(tester, screen, dark: dark);
          expect(
            tester.takeException(),
            isNull,
            reason: '${screen.runtimeType}',
          );
        }
      },
    );
  }
  // T7: horizontal y tablet, también sin desborde.
  for (final size in const [Size(800, 360), Size(1024, 768)]) {
    testWidgets('pantallas a ${size.width.round()} × ${size.height.round()} '
        'sin overflow', (tester) async {
      for (final screen in <Widget>[
        const MyDayScreen(),
        const AccountScreen(),
        const WorksListScreen(),
        const WorkDetailScreen(workId: 'w1'),
        const SectorsListScreen(),
        const SectorDetailScreen(sectorId: 's1'),
        const NotesListScreen(),
        const NoteDetailScreen(noteId: 'n1'),
        const RemindersScreen(),
        const ReminderFormScreen(),
      ]) {
        await _pump(tester, screen, size: size, scale: 1.3);
        expect(
          tester.takeException(),
          isNull,
          reason: '${screen.runtimeType} a $size',
        );
      }
    });
  }
  testWidgets('T7: a 1024 dp el menú queda fijo y el contenido mide 720', (
    tester,
  ) async {
    await _pump(
      tester,
      const WorksListScreen(),
      shell: true,
      scale: 1,
      size: const Size(1024, 768),
    );
    expect(tester.takeException(), isNull);
    // Menú permanente, sin botón para abrirlo.
    expect(find.byKey(const ValueKey('main_navigation')), findsOneWidget);
    expect(find.byKey(const ValueKey('drawer_open')), findsNothing);
    expect(find.byKey(const ValueKey('drawer_close')), findsNothing);
    // Contenido centrado y acotado.
    final list = tester.getRect(find.byKey(const ValueKey('works_list')));
    expect(list.width, lessThanOrEqualTo(720));
    // Cards de proyecto en dos columnas.
    final a = tester.getRect(find.byKey(const ValueKey('work_w1')));
    final b = tester.getRect(find.byKey(const ValueKey('work_w2')));
    expect(a.top, b.top);
  });
  testWidgets('T7: cambiar de ancho en uso no rompe el shell', (tester) async {
    await _pump(
      tester,
      const WorksListScreen(),
      shell: true,
      scale: 1,
      size: const Size(1024, 768),
    );
    // Lo escrito sobrevive al cruzar los umbrales de 600 y 840 dp.
    await tester.enterText(find.byKey(const ValueKey('works_search')), 'señal');
    for (final size in const [
      Size(360, 800),
      Size(1024, 768),
      Size(800, 360),
    ]) {
      tester.view.physicalSize = size;
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull, reason: '$size');
      expect(find.text('señal'), findsOneWidget, reason: '$size');
    }
  });
  testWidgets('T7: girar no pierde el desplazamiento del detalle', (
    tester,
  ) async {
    await _pump(tester, const WorkDetailScreen(workId: 'w1'), scale: 1);
    final list = find
        .descendant(
          of: find.byKey(const ValueKey('work_detail_list')),
          matching: find.byType(Scrollable),
        )
        .first;
    tester.state<ScrollableState>(list).position.jumpTo(200);
    await tester.pumpAndSettle();
    // A 800 dp se cruza el umbral de 600: el contenido se acota a 720.
    tester.view.physicalSize = const Size(800, 360);
    await tester.pumpAndSettle();
    expect(tester.state<ScrollableState>(list).position.pixels, 200);
  });
  testWidgets('menú en horizontal: las secciones entran y Salir se alcanza', (
    tester,
  ) async {
    await _pump(
      tester,
      const WorksListScreen(),
      shell: true,
      scale: 1,
      size: const Size(800, 360),
    );
    await tester.tap(find.byKey(const ValueKey('drawer_open')));
    await tester.pumpAndSettle();
    final list = tester.getRect(find.byKey(const ValueKey('drawer_list')));
    // La lista ocupa casi todo el alto: el pie se desplaza con ella.
    expect(list.height, greaterThan(250));
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey('nav_logout')),
      100,
      scrollable: find.descendant(
        of: find.byKey(const ValueKey('drawer_list')),
        matching: find.byType(Scrollable),
      ),
    );
    expect(find.byKey(const ValueKey('nav_logout')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
  testWidgets('letra al 200 %: el orden de Proyectos se lee entero', (
    tester,
  ) async {
    await _pump(tester, const WorksListScreen(), scale: 2);
    expect(tester.takeException(), isNull);
    final box = tester.getRect(find.byKey(const ValueKey('works_sort_box')));
    // Va en su propio renglón, a todo el ancho.
    expect(box.width, greaterThan(300));
    expect(find.text('Más recientes'), findsOneWidget);
  });
  testWidgets('T7: a 360 dp el menú sigue siendo modal', (tester) async {
    await _pump(tester, const WorksListScreen(), shell: true, scale: 1);
    expect(find.byKey(const ValueKey('main_navigation')), findsNothing);
    expect(find.byKey(const ValueKey('drawer_open')), findsOneWidget);
  });
  for (final dark in [false, true]) {
    testWidgets('detalle de tarea en pantalla completa, sin bottom sheet '
        '(${dark ? "oscuro" : "claro"})', (tester) async {
      await _pump(
        tester,
        Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () => showTaskDetail(
                context,
                _task,
                canEdit: true,
                canManageMyDay: true,
              ),
              child: const Text('abrir detalle'),
            ),
          ),
        ),
        dark: dark,
      );
      await tester.tap(find.text('abrir detalle'));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      // Ruta a pantalla completa: ni hoja inferior ni arrastre.
      expect(find.byType(BottomSheet), findsNothing);
      expect(find.byType(DraggableScrollableSheet), findsNothing);
      final route = ModalRoute.of(
        tester.element(find.byKey(const ValueKey('task_detail_list'))),
      )!;
      expect(route, isA<MaterialPageRoute<void>>());
      expect((route as MaterialPageRoute<void>).fullscreenDialog, isTrue);
      // AppBar de 64 con el cierre, la marca y la miga (boceto P09).
      expect(
        tester
            .getSize(
              find.descendant(
                of: find.byType(TaskDetailSheet),
                matching: find.byType(AppBar),
              ),
            )
            .height,
        64,
      );
      // La barra dice de dónde es la tarea; el título va en el cuerpo
      // (piloto premium P09).
      expect(
        find.descendant(
          of: find.byType(AppBar),
          matching: find.text('Señalética · Local Mendoza'),
        ),
        findsOneWidget,
      );
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('task_text_field')))
            .controller!
            .text,
        'Preparar originales para impresión',
      );
      // Subtareas como sección; historial y borrar (en `danger`) en el menú ⋯.
      await tester.scrollUntilVisible(
        find.text('SUBTAREAS'),
        200,
        scrollable: find
            .descendant(
              of: find.byKey(const ValueKey('task_detail_list')),
              matching: find.byType(Scrollable),
            )
            .first,
      );
      await tester.tap(find.byKey(const ValueKey('task_more')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('task_history')), findsOneWidget);
      final danger = (dark ? GenColors.dark : GenColors.light).danger;
      expect(
        tester
            .widget<Text>(
              find.descendant(
                of: find.byKey(const ValueKey('task_delete')),
                matching: find.text('Borrar tarea'),
              ),
            )
            .style
            ?.color,
        danger,
      );
      await tester.tapAt(const Offset(4, 4));
      await tester.pumpAndSettle();
      // El estado vigente se ve habilitado (no atenuado).
      await tester.scrollUntilVisible(
        find.byKey(const ValueKey('task_status')),
        -200,
        scrollable: find
            .descendant(
              of: find.byKey(const ValueKey('task_detail_list')),
              matching: find.byType(Scrollable),
            )
            .first,
      );
      expect(await statusOptionEnabled(tester, 'open'), isTrue);
      // Cerrar vuelve a la pantalla de origen.
      await tester.tap(find.byKey(const ValueKey('task_close')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('task_detail_list')), findsNothing);
      expect(find.text('abrir detalle'), findsOneWidget);
    });
  }
  testWidgets('búsqueda y grupo combinan filtros de proyectos', (tester) async {
    await _pump(tester, const WorksListScreen());
    // El grupo se elige en el panel de Filtros, como en la web.
    await _scrollWorks(
      tester,
      find.byKey(const ValueKey('works_filters_toggle')),
    );
    await tester.tap(find.byKey(const ValueKey('works_filters_toggle')));
    await tester.pumpAndSettle();
    final group = find.descendant(
      of: find.byKey(const ValueKey('works_toolbar')),
      matching: find.text('Diseño'),
    );
    await _scrollWorks(tester, group);
    await tester.tap(group);
    await tester.pumpAndSettle();
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('works_toolbar')),
        matching: find.text('Grupo: Diseño'),
      ),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('work_w1')), findsNothing);
    expect(find.byKey(const ValueKey('work_w2')), findsOneWidget);
    await tester.enterText(
      find.byKey(const ValueKey('works_search')),
      'no existe',
    );
    await tester.pumpAndSettle();
    expect(
      find.text('Sin proyectos que coincidan con el filtro.'),
      findsOneWidget,
    );
  });
  testWidgets('swipes ejecutan completar y Mi día sin descartar la fila', (
    tester,
  ) async {
    var done = 0, day = 0;
    await _pump(
      tester,
      Scaffold(
        body: ListView(
          children: [
            TaskTile(
              task: _task,
              onTap: () {},
              onToggleDone: () => done++,
              onToggleMyDay: () => day++,
            ),
          ],
        ),
      ),
    );
    final tile = find.byKey(const ValueKey('task_swipe_t1'));
    await tester.drag(tile, const Offset(300, 0));
    await tester.pumpAndSettle();
    expect(done, 1);
    expect(tile, findsOneWidget);
    await tester.drag(tile, const Offset(-300, 0));
    await tester.pumpAndSettle();
    expect(day, 1);
  });
  testWidgets('tarea sin permiso no habilita checkbox ni swipe', (
    tester,
  ) async {
    final task = Task.fromJson({
      'id': 'read',
      'displayText': 'Solo lectura',
      'canToggle': false,
      'canManageMyDay': false,
    });
    await _pump(
      tester,
      Scaffold(
        body: TaskTile(
          task: task,
          onTap: () {},
          onToggleDone: () => fail('sin permiso'),
          onToggleMyDay: () => fail('sin permiso'),
        ),
      ),
    );
    expect(find.byType(Dismissible), findsNothing);
    expect(tester.widget<Checkbox>(find.byType(Checkbox)).onChanged, isNull);
  });
  testWidgets(
    'el drawer conserva la búsqueda al recorrer todas las secciones',
    (tester) async {
      await _pump(tester, const WorksListScreen(), shell: true);
      await tester.enterText(
        find.byKey(const ValueKey('works_search')),
        'Cartelería',
      );
      for (final key in [
        'nav_day',
        'nav_sectors',
        'nav_notes',
        'nav_reminders',
        'nav_account',
        'nav_works',
      ]) {
        await tester.tap(find.byKey(const ValueKey('drawer_open')));
        await tester.pumpAndSettle();
        await tester.scrollUntilVisible(
          find.byKey(ValueKey(key)).hitTestable(),
          220,
          scrollable: find
              .descendant(
                of: find.byKey(const ValueKey('drawer_list')),
                matching: find.byType(Scrollable),
              )
              .first,
        );
        await tester.tap(find.byKey(ValueKey(key)));
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
        expect(find.byType(NavigationBar), findsNothing);
        expect(
          tester.state<ScaffoldState>(find.byType(Scaffold).first).isDrawerOpen,
          false,
        );
      }
      expect(
        tester
                .widget<TextField>(find.byKey(const ValueKey('works_search')))
                .controller
                ?.text ??
            (tester.widget<EditableText>(
              find.byType(EditableText),
            )).controller.text,
        'Cartelería',
      );
      expect(find.byKey(const ValueKey('work_w1')), findsNothing);
    },
  );
  for (final dark in [false, true]) {
    testWidgets('drawer accesible y seleccionado a 150 %, tema $dark', (
      tester,
    ) async {
      await _pump(tester, const WorksListScreen(), shell: true, dark: dark);
      await tester.tap(find.byKey(const ValueKey('drawer_open')));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      // "Proyectos" es un rótulo de sección (como la web): el ítem
      // seleccionado es "Todos los proyectos".
      expect(
        tester
            .widget<ListTile>(find.byKey(const ValueKey('nav_works_all')))
            .selected,
        true,
      );
      expect(find.text('Tomás'), findsOneWidget);
      await tester.scrollUntilVisible(
        find.byKey(const ValueKey('nav_account')).hitTestable(),
        220,
        scrollable: find
            .descendant(
              of: find.byKey(const ValueKey('drawer_list')),
              matching: find.byType(Scrollable),
            )
            .first,
      );
      expect(
        tester.getSize(find.byKey(const ValueKey('nav_account'))).height,
        greaterThanOrEqualTo(48),
      );
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(
        tester.state<ScaffoldState>(find.byType(Scaffold).first).isDrawerOpen,
        false,
      );
      expect(find.byKey(const ValueKey('works_search')), findsOneWidget);
    });
  }
  for (final dark in [false, true]) {
    testWidgets(
      'DS-17 detalle de proyecto como la web: migas, resumen y pestañas '
      '(${dark ? "oscuro" : "claro"})',
      (tester) async {
        await _pump(tester, const WorkDetailScreen(workId: 'w1'), dark: dark);
        expect(tester.takeException(), isNull);
        final c = dark ? GenColors.dark : GenColors.light;
        // Migas «Todos los proyectos / Nombre».
        expect(
          find.byKey(const ValueKey('work_breadcrumb_root')),
          findsOneWidget,
        );
        expect(find.text('Todos los proyectos'), findsOneWidget);
        // Card de resumen con sus rótulos.
        expect(find.byType(WorkSummaryPanel), findsOneWidget);
        expect(
          find.descendant(
            of: find.byType(WorkSummaryPanel),
            matching: find.text('Señalética · Local Mendoza'),
          ),
          findsOneWidget,
        );
        // Rótulos de sección en 11/700 mayúsculas (P07-M3).
        for (final label in [
          'AVANCE',
          'FECHA LÍMITE',
          'ETIQUETAS',
          'CÓDIGO / CARPETA',
        ]) {
          expect(find.text(label), findsOneWidget, reason: label);
        }
        expect(find.text('Espacio personal'), findsOneWidget);
        expect(find.text('Activo'), findsOneWidget);
        expect(find.text('Sin fecha'), findsOneWidget);
        expect(find.text('GW-024'), findsOneWidget);
        // Nombre 20/700 y avance en brand.
        final name = tester.widget<Text>(
          find.descendant(
            of: find.byType(WorkSummaryPanel),
            matching: find.text('Señalética · Local Mendoza'),
          ),
        );
        expect(
          (name.style!.fontSize, name.style!.fontWeight),
          (20, FontWeight.w700),
        );
        expect(
          tester
              .widget<LinearProgressIndicator>(
                find.descendant(
                  of: find.byType(WorkSummaryPanel),
                  matching: find.byType(LinearProgressIndicator),
                ),
              )
              .color,
          c.brand,
        );
        // Pestañas (la lista es perezosa a 1.5×: se baja hasta ellas).
        await tester.scrollUntilVisible(
          find.byType(GenTabBar).hitTestable(),
          200,
          scrollable: find
              .descendant(
                of: find.byKey(const ValueKey('work_detail_list')),
                matching: find.byType(Scrollable),
              )
              .first,
        );
        expect(find.byType(GenTabBar), findsOneWidget);
        for (final tab in ['Tareas', 'Documentos', 'Archivos']) {
          expect(
            find.descendant(
              of: find.byType(GenTabBar),
              matching: find.text(tab),
            ),
            findsOneWidget,
            reason: tab,
          );
        }
        // Sección general con su rótulo.
        await tester.scrollUntilVisible(
          find.text('TAREAS GENERALES').hitTestable(),
          200,
          scrollable: find
              .descendant(
                of: find.byKey(const ValueKey('work_detail_list')),
                matching: find.byType(Scrollable),
              )
              .first,
        );
        expect(find.text('TAREAS GENERALES'), findsOneWidget);
      },
    );
  }
  testWidgets('DS-17 copiar código de carpeta usa el portapapeles', (
    tester,
  ) async {
    String? copied;
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        if (call.method == 'Clipboard.setData') {
          copied = (call.arguments as Map)['text'] as String?;
        }
        return null;
      },
    );
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        null,
      ),
    );
    await _pump(tester, const WorkDetailScreen(workId: 'w1'), scale: 1);
    await tester.tap(find.byKey(const ValueKey('work_copy_code')));
    await tester.pump();
    expect(copied, 'GW-024');
    expect(find.text('Código copiado'), findsOneWidget);
  });
  for (final dark in [false, true]) {
    testWidgets('DS-18 sectores como la web: encabezado, panel, ámbito y card '
        '(${dark ? "oscuro" : "claro"})', (tester) async {
      await _pump(tester, const SectorsListScreen(), dark: dark);
      expect(tester.takeException(), isNull);
      final c = dark ? GenColors.dark : GenColors.light;
      expect(find.text('Sectores'), findsOneWidget);
      expect(
        find.text('Tareas y proyectos organizados por área de trabajo.'),
        findsOneWidget,
      );
      expect(find.byKey(const ValueKey('sectors_search')), findsOneWidget);
      // El contador es el rótulo de la lista (P05-M4).
      expect(find.text('1 SECTOR'), findsOneWidget);
      // Encabezado de ámbito en `sectionLabel` mayúsculas con su conteo.
      expect(find.text('PERSONAL'), findsOneWidget);
      // P11-M4: rótulo sin card, con la cantidad y los pendientes a la
      // derecha.
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('sectors_section_scope:personal')),
          matching: find.textContaining('1 sector · 8 pendientes'),
        ),
        findsOneWidget,
      );
      expect(
        find.ancestor(
          of: find.byKey(const ValueKey('sectors_section_scope:personal')),
          matching: find.byWidgetPredicate(
            (w) => w is Material && w.color == c.field,
          ),
        ),
        findsNothing,
      );
      await tester.scrollUntilVisible(
        find.byKey(const ValueKey('sector_s1')).hitTestable(),
        200,
        scrollable: find
            .descendant(
              of: find.byKey(const ValueKey('sectors_list')),
              matching: find.byType(Scrollable),
            )
            .first,
      );
      expect(find.text('Impresión y terminaciones'), findsOneWidget);
      // Como la web: los pendientes van en el contador de la card.
      expect(find.text('8 pendientes · 12 tareas'), findsNothing);
      expect(find.text('8'), findsWidgets);
      expect(find.textContaining('· 33%'), findsOneWidget);
    });
  }
  testWidgets('DS-18 detalle de sector como la web: migas, resumen y tareas', (
    tester,
  ) async {
    await _pump(tester, const SectorDetailScreen(sectorId: 's1'), scale: 1);
    expect(tester.takeException(), isNull);
    expect(find.byKey(const ValueKey('sector_board_list')), findsOneWidget);
    expect(find.byType(Breadcrumb), findsOneWidget);
    expect(find.text('Sectores'), findsOneWidget);
    expect(find.byType(SectorSummaryPanel), findsOneWidget);
    // P12-M3: rótulo 11/700; el color va como punto junto al título, sin
    // la banda «Color del sector».
    expect(find.text('AVANCE'), findsOneWidget);
    expect(find.text('Color del sector'), findsNothing);
    expect(find.text('0 proyectos vinculados'), findsOneWidget);
    expect(find.text('Espacio personal'), findsOneWidget); // ámbito personal
    expect(find.byKey(const ValueKey('sector_filter')), findsOneWidget);
    // P12: a todo el ancho de la card.
    expect(
      tester
          .widget<SegmentedButton<bool?>>(
            find.byKey(const ValueKey('sector_filter')),
          )
          .expandedInsets,
      EdgeInsets.zero,
    );
    // Los rótulos no se parten en 360 dp.
    expect(
      tester.getSize(find.text('Pendientes')).height,
      tester.getSize(find.text('Todas')).height,
    );
    expect(find.byKey(const ValueKey('task_view_toggle')), findsOneWidget);
    expect(find.textContaining('Sin tareas todavía'), findsOneWidget);
  });
  for (final dark in [false, true]) {
    testWidgets(
      'DS-20 Mis notas: encabezado de la web y cards con extracto de 2 líneas '
      '(${dark ? "oscuro" : "claro"})',
      (tester) async {
        await _pump(tester, const NotesListScreen(), dark: dark);
        expect(tester.takeException(), isNull);
        final c = dark ? GenColors.dark : GenColors.light;
        expect(find.text('Mis notas'), findsOneWidget);
        expect(
          find.text('Tu espacio para escribir, organizar ideas y documentar.'),
          findsOneWidget,
        );
        expect(find.byKey(const ValueKey('notes_create')), findsOneWidget);
        expect(find.byType(FloatingActionButton), findsNothing);
        final card = find.byKey(const ValueKey('note_n1'));
        expect(card, findsOneWidget);
        expect(
          find.descendant(
            of: card,
            matching: find.text('Reunión de producción'),
          ),
          findsOneWidget,
        );
        final preview = tester.widget<Text>(
          find.descendant(
            of: card,
            matching: find.text(
              'Confirmar medidas antes de enviar a impresión.',
            ),
          ),
        );
        expect(preview.maxLines, 2);
        expect(preview.style!.color, c.muted);
        // P15-M1: la fecha va en el renglón del título, en 12 gris; Mono
        // solo si lleva cifras.
        final row = find
            .ancestor(
              of: find.text('Reunión de producción'),
              matching: find.byType(Row),
            )
            .first;
        final texts = tester
            .widgetList<Text>(
              find.descendant(of: row, matching: find.byType(Text)),
            )
            .toList();
        expect(texts, hasLength(2));
        final date = texts.last;
        expect(date.style!.fontSize, 12);
        expect(date.style!.color, c.muted);
        expect(
          date.style!.fontFamily == 'RobotoMono',
          date.data!.contains(RegExp(r'\d')),
        );
        // P15-M2: sin ícono en la card.
        expect(
          find.descendant(of: card, matching: find.byType(Icon)),
          findsNothing,
        );
      },
    );
  }
  testWidgets('P22 Vence hoy: una cabecera con el contador y sin bloque', (
    tester,
  ) async {
    await _pump(tester, const RemindersScreen(deliveriesOnly: true));
    expect(tester.takeException(), isNull);
    expect(find.text('Vence hoy  0'), findsOneWidget);
    expect(find.text('Avisos pendientes'), findsNothing);
    expect(find.text('Estás al día'), findsOneWidget);
  });
  testWidgets('P24b App móvil: el QR codifica la dirección del sistema', (
    tester,
  ) async {
    await _pump(tester, const MobileAppScreen(), scale: 1);
    expect(tester.takeException(), isNull);
    final qr = tester.widget<ConnectQr>(find.byType(ConnectQr));
    // El mismo enlace que arma la web, y la app lo vuelve a leer.
    expect(
      qr.payload,
      'genwork://connect?server=https%3A%2F%2Fwork.empresa.com',
    );
    expect(
      parseConnectPayload(qr.payload),
      Uri.parse('https://work.empresa.com'),
    );
    expect(tester.getSize(find.byType(QrImageView)), const Size(200, 200));
    expect(find.byKey(const ValueKey('mobile_app_qr')), findsOneWidget);
    expect(find.byKey(const ValueKey('mobile_app_step_3')), findsOneWidget);
    // Pestaña y título con el mismo nombre, como en toda Configuración.
    expect(find.text('App móvil'), findsNWidgets(2));
  });
  testWidgets('T2 Proyectos: con 300 proyectos solo arma las cards visibles', (
    tester,
  ) async {
    await _pump(
      tester,
      const WorksListScreen(),
      scale: 1,
      works: [
        for (var i = 0; i < 300; i++)
          WorkSummary.fromJson({
            'id': 'many$i',
            'name': 'Proyecto $i',
            'taskCounts': {'done': 0, 'total': 1},
          }),
      ],
    );
    expect(tester.takeException(), isNull);
    final built = find.byType(WorkCard, skipOffstage: false).evaluate().length;
    expect(built, greaterThan(0));
    expect(built, lessThan(20));
  });
  testWidgets('T2 sector: con 300 tareas solo arma las filas visibles', (
    tester,
  ) async {
    await _pump(
      tester,
      const SectorDetailScreen(sectorId: 's1'),
      scale: 1,
      board: SectorBoard.fromJson({
        'sector': {'id': 's1', 'name': 'Impresión'},
        'level': 'operate',
        'loose': [
          for (var i = 0; i < 300; i++)
            {
              'id': 'many$i',
              'displayText': 'Tarea $i',
              'rawText': 'Tarea $i',
              'status': {
                'id': 'open',
                'name': 'En curso',
                'type': 'IN_PROGRESS',
              },
            },
        ],
      }),
    );
    expect(tester.takeException(), isNull);
    final built = find.byType(TaskTile, skipOffstage: false).evaluate().length;
    expect(built, greaterThan(0));
    expect(built, lessThan(30));
  });
  testWidgets('volver a Proyectos conserva el detalle y su retroceso', (
    tester,
  ) async {
    await _pump(tester, const WorksListScreen(), shell: true);
    await _scrollWorks(tester, find.byKey(const ValueKey('work_w1')));
    await tester.tap(find.byKey(const ValueKey('work_w1')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('work_detail_list')), findsOneWidget);
    tester.state<ScaffoldState>(find.byType(Scaffold).first).openDrawer();
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('nav_notes')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('drawer_open')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('nav_works')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('work_detail_list')), findsOneWidget);
    await tester.tap(find.byType(BackButton));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('works_search')), findsOneWidget);
  });
  testWidgets('crear tarea usa la sección elegida y respeta solo lectura', (
    tester,
  ) async {
    final actions = _TaskActionsFake();
    await _pump(tester, const WorkDetailScreen(workId: 'w1'), actions: actions);
    await tester.tap(
      find.byKey(const ValueKey('work_composer_section_general')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('Preparación de originales').last);
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('task_composer_field')),
      'Revisar medidas',
    );
    await tester.tap(find.byKey(const ValueKey('task_composer_send')));
    await tester.pumpAndSettle();
    expect(actions.objective, 'o1');
    await tester.pumpWidget(const SizedBox());
    await _pump(tester, const WorkDetailScreen(workId: 'w1'), readOnly: true);
    expect(find.byKey(const ValueKey('task_composer_field')), findsNothing);
  });
  testWidgets(
    'mención de sector no habilita edición aunque la tarea tenga permisos',
    (tester) async {
      await _pump(
        tester,
        Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () => showTaskDetail(
                context,
                _task,
                canEdit: false,
                readOnly: true,
              ),
              child: const Text('Abrir'),
            ),
          ),
        ),
      );
      await tester.tap(find.text('Abrir'));
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('task_text_field')))
            .enabled,
        false,
      );
      expect(find.byKey(const ValueKey('task_my_day')), findsNothing);
    },
  );
  testWidgets(
    'salir de una nota espera el guardado y conserva cambios si falla',
    (tester) async {
      final repo = _NotesRepositoryFake();
      await _pump(
        tester,
        Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () => Navigator.push(
                context,
                MaterialPageRoute<void>(
                  builder: (_) => const NoteDetailScreen(noteId: 'n1'),
                ),
              ),
              child: const Text('Abrir nota'),
            ),
          ),
        ),
        notesRepository: repo,
      );
      await tester.tap(find.text('Abrir nota'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('note_body')),
        'Medidas confirmadas',
      );
      await tester.pump();
      await tester.tap(find.byType(BackButton));
      await tester.pump();
      expect(find.byKey(const ValueKey('note_body')), findsOneWidget);
      repo.save.completeError(Exception('sin conexión'));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('note_body')), findsOneWidget);
      expect(find.text('Medidas confirmadas'), findsOneWidget);
      repo.save = Completer<void>();
      await tester.pump();
      await tester.tap(find.byType(BackButton));
      await tester.pump();
      repo.save.complete();
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('note_body')), findsNothing);
    },
  );
  if (const bool.fromEnvironment('UI_PREVIEWS')) {
    for (final dark in [false, true]) {
      testWidgets('captura ${dark ? 'oscuro' : 'claro'}', (tester) async {
        debugDisableShadows = false;
        await _pump(
          tester,
          const WorksListScreen(),
          dark: dark,
          scale: 1,
          shell: true,
        );
        await tester.tap(find.byKey(const ValueKey('drawer_open')));
        await tester.pumpAndSettle();
        await tester.pumpAndSettle();
        expect(
          find.descendant(
            of: find.byType(Drawer),
            matching: find.byType(BrandName),
          ),
          findsOneWidget,
        );
        await tester.runAsync(() async {
          final boundary = tester.renderObject<RenderRepaintBoundary>(
            find.byKey(const ValueKey('preview')),
          );
          final picture = await boundary.toImage(pixelRatio: 2);
          final bytes = await picture.toByteData(
            format: ui.ImageByteFormat.png,
          );
          await File(
            '../.context/drawer-${dark ? 'dark' : 'light'}.png',
          ).writeAsBytes(bytes!.buffer.asUint8List());
          picture.dispose();
        });
        debugDisableShadows = true;
      });
    }
  }
  test('contraste AA en ambos temas', () {
    double contrast(Color a, Color b) {
      final x = a.computeLuminance(), y = b.computeLuminance();
      return ((x > y ? x : y) + .05) / ((x < y ? x : y) + .05);
    }

    for (final theme in [AppTheme.light(), AppTheme.dark()]) {
      final c = theme.colorScheme;
      for (final pair in [
        (c.onSurface, c.surface),
        (c.onSurfaceVariant, c.surface),
        (c.onPrimary, c.primary),
        (c.onPrimaryContainer, c.primaryContainer),
      ]) {
        expect(contrast(pair.$1, pair.$2), greaterThanOrEqualTo(4.5));
      }
    }
  });
}

class _TaskActionsFake implements TaskActions {
  String? objective;
  @override
  Future<Task> create(
    String text, {
    String? workId,
    String? sectorId,
    String? parentId,
    String? objectiveId,
  }) async {
    objective = objectiveId;
    return _task;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _NotesRepositoryFake implements NotesRepository {
  Completer<void> save = Completer<void>();
  @override
  Future<Note> update(String id, {String? title, Object? content}) async {
    await save.future;
    return _note;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _TestSession extends SessionController {
  @override
  Future<SessionState> build() async => SignedIn(
    serverUrl: Uri.parse('https://work.empresa.com'),
    token: 'test',
    user: AppUser.fromJson({
      'id': 'u1',
      'name': 'Tomás',
      'email': 'tomas@empresa.com',
      'role': 'MEMBER',
    }),
  );
}
