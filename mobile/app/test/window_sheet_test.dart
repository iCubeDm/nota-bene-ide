import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/window_sheet.dart';
import 'package:nb_app/comments/strings.g.dart';
import 'package:nb_channel/nb_channel.dart' show ChannelError, HostWindow;
import 'package:nb_protocol/nb_protocol.dart' show AgentMode;
import 'package:nb_app/theme.dart';

import 'controls_test.dart' show models;
import 'support/fakes.dart';
import 'support/rig.dart';

Map<String, Object?> session() => {
  'kind': 'session',
  'id': 's',
  'root': '/home/u/notes',
  'title': 'Spec work',
  'model': 'sonnet',
};

Map<String, Object?> hello({
  bool compact = true,
  bool clear = true,
  List<String> modes = const ['default', 'plan'],
  String? provider,
}) => {
  'kind': 'hello',
  'protocol': 41,
  'capabilities': Rig.caps(
    compact: compact,
    clear: clear,
    modes: modes,
    provider: provider,
  ),
};

Finder inSheet(Finder f) =>
    find.descendant(of: find.byType(WindowSheet), matching: f);

void main() {
  late Rig r;
  setUp(() => r = Rig());
  tearDown(() => r.dispose());

  Future<void> sheet(
    WidgetTester t, {
    Map<String, Object?>? hi,
    List<Map<String, Object?>> events = const [],
    void Function()? before,
  }) async {
    await r.open(t, hello: hi ?? hello(), events: [session(), ...events]);
    before?.call();
    await t.tap(find.text('Spec work'));
    await t.pumpAndSettle();
  }

  testWidgets('the header title opens the sheet with title and folder', (
    t,
  ) async {
    await sheet(t);
    expect(find.text('Spec work'), findsNWidgets(2));
    expect(find.text('/home/u/notes'), findsOneWidget);
  });

  Finder rowOf(String text) => find.ancestor(
    of: inSheet(find.text(text)),
    matching: find.byType(InkWell),
  );

  testWidgets('one row per mode with its description; a tap asks for it', (
    t,
  ) async {
    await sheet(t);
    r.event({'kind': 'mode', 'mode': 'plan'});
    await t.pumpAndSettle();
    expect(find.byWidgetPredicate((w) => w is SegmentedButton), findsNothing);
    expect(
      find.text(modeDescription(AgentMode.default_, 'en')),
      findsOneWidget,
    );
    expect(find.text(modeDescription(AgentMode.plan, 'en')), findsOneWidget);
    final plan = rowOf(modeLabel(AgentMode.plan, 'en'));
    final dflt = rowOf(modeLabel(AgentMode.default_, 'en'));
    expect(t.getSize(plan.first).height, greaterThanOrEqualTo(48));
    // the current one carries the check
    expect(
      find.descendant(of: plan.first, matching: find.byIcon(Icons.check)),
      findsOneWidget,
    );
    await t.tap(find.text(modeLabel(AgentMode.default_, 'en')));
    await t.pumpAndSettle();
    final m = r.sent.single;
    expect((m['type'], m['mode']), ('mode', 'default'));
    // the shown mode follows the server's event, not the tap
    expect(
      find.descendant(of: plan.first, matching: find.byIcon(Icons.check)),
      findsOneWidget,
    );
    r.event({'kind': 'mode', 'mode': 'default', 'ack': m['id']});
    await t.pumpAndSettle();
    expect(
      find.descendant(of: dflt.first, matching: find.byIcon(Icons.check)),
      findsOneWidget,
    );
    expect(
      find.descendant(of: plan.first, matching: find.byIcon(Icons.check)),
      findsNothing,
    );
  });

  testWidgets('modes without prompts are in the danger colour', (t) async {
    await sheet(t, hi: hello(modes: ['default', 'auto']));
    final danger = Theme.of(
      t.element(find.byType(WindowSheet)),
    ).extension<NbColors>()!.destructive;
    Color? colorOf(AgentMode m) =>
        t.widget<Text>(inSheet(find.text(modeLabel(m, 'en')))).style?.color;
    expect(colorOf(AgentMode.auto), danger);
    expect(colorOf(AgentMode.default_), isNot(danger));
  });

  testWidgets('the modes take the web\'s texts', (t) async {
    await sheet(
      t,
      hi: hello(
        modes: ['codex-read-only', 'codex-workspace'],
        provider: 'codex',
      ),
    );
    r.event({'kind': 'mode', 'mode': 'codex-read-only'});
    await t.pumpAndSettle();
    expect(
      inSheet(find.text(modeLabel(AgentMode.codexReadOnly, 'en'))),
      findsOneWidget,
    );
    expect(
      find.text(modeDescription(AgentMode.codexReadOnly, 'en')),
      findsOneWidget,
    );
  });

  testWidgets('no modes, no mode row and no heading', (t) async {
    await sheet(t, hi: hello(modes: []));
    expect(find.byWidgetPredicate((w) => w is SegmentedButton), findsNothing);
    expect(find.text('Mode'), findsNothing);
  });

  testWidgets('one mode, no mode row and no heading', (t) async {
    await sheet(t, hi: hello(modes: ['default']));
    expect(find.byWidgetPredicate((w) => w is SegmentedButton), findsNothing);
    expect(find.text('Mode'), findsNothing);
  });

  testWidgets('the model is in the sheet also where it cannot be switched', (
    t,
  ) async {
    await sheet(t);
    expect(inSheet(find.text('Model')), findsOneWidget);
    expect(inSheet(find.text('sonnet')), findsOneWidget);
    expect(inSheet(find.text('Model and effort')), findsNothing);
  });

  testWidgets('Restart asks, then sends', (t) async {
    await sheet(t);
    await t.tap(find.text('Restart the agent'));
    await t.pumpAndSettle();
    expect(r.sent, isEmpty);
    await t.tap(find.widgetWithText(FilledButton, 'Restart'));
    await t.pumpAndSettle();
    expect(r.sent.single, {'type': 'restart'});
  });

  testWidgets('busy: Restart is not off', (t) async {
    await sheet(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': 'go', 'ts': 1},
      ],
    );
    await t.tap(find.text('Restart the agent'));
    await t.pumpAndSettle();
    expect(find.byType(AlertDialog), findsOneWidget);
  });

  Map<String, Object?> pending(bool on) => {
    'kind': 'restart-pending',
    'pending': on,
  };

  /// The window's answers: whether a launcher runs it, and what a restart gets.
  void serves({bool supervised = true, int status = 200, String body = '{}'}) =>
      r.ch.onHttp = (port, method, path) async => method == 'GET'
      ? answer(200, '{"supervised":$supervised}')
      : answer(status, body);

  List<(String, String)> posts() => [
    for (final c in r.ch.calls)
      if (c.method == 'POST') (c.path, utf8.decode(c.body)),
  ];

  testWidgets('the server restarts at a tap and waits for its own pause', (
    t,
  ) async {
    await sheet(t, before: serves);
    await t.tap(find.text('Restart the server'));
    await t.pumpAndSettle();
    expect(posts(), [('/restart-server', '{}')]);
    expect(find.byType(WindowSheet), findsNothing);
    expect(find.byType(SnackBar), findsNothing);
  });

  testWidgets('no launcher, no restart of the server', (t) async {
    await sheet(t, before: () => serves(supervised: false));
    expect(find.text('Restart the agent'), findsOneWidget);
    expect(find.text('Restart the server'), findsNothing);
  });

  testWidgets('a pending restart: the chip cancels it', (t) async {
    await r.open(t, hello: hello(), events: [session()]);
    serves();
    r.event(pending(true));
    await t.pumpAndSettle();
    expect(find.text('Restart pending'), findsOneWidget);
    await t.tap(find.text('Cancel'));
    await t.pumpAndSettle();
    expect(posts(), [('/restart-server/cancel', '{}')]);
    r.event(pending(false));
    await t.pumpAndSettle();
    expect(find.text('Restart pending'), findsNothing);
  });

  testWidgets(
    'a pending restart: the tile restarts at once, after a question',
    (t) async {
      await sheet(
        t,
        before: () {
          serves();
          r.event(pending(true));
        },
      );
      await t.tap(find.text('Restart the server now'));
      await t.pumpAndSettle();
      expect(posts(), isEmpty);
      await t.tap(find.widgetWithText(FilledButton, 'Restart now'));
      await t.pumpAndSettle();
      expect(posts(), [('/restart-server', '{"now":true}')]);
    },
  );

  testWidgets('a refused restart is said', (t) async {
    await sheet(t, before: () => serves(status: 409, body: 'exiting'));
    await t.tap(find.text('Restart the server'));
    await t.pumpAndSettle();
    expect(find.text('Could not restart the server: exiting'), findsOneWidget);
  });

  testWidgets('the answer lost with the server that restarts is no failure', (
    t,
  ) async {
    await sheet(
      t,
      before: () => r.ch.onHttp = (port, method, path) async => method == 'GET'
          ? answer(200, '{"supervised":true}')
          : throw ChannelError('closed'),
    );
    await t.tap(find.text('Restart the server'));
    await t.pumpAndSettle();
    expect(find.byType(SnackBar), findsNothing);
  });

  testWidgets('Clear, Compact and Stats are not here: they are the context '
      'sheet\'s', (t) async {
    await sheet(t);
    expect(find.text('Clear'), findsNothing);
    expect(find.text('Compact'), findsNothing);
    expect(find.text('Stats'), findsNothing);
    expect(find.text('Restart the agent'), findsOneWidget);
  });

  testWidgets('the model row shows the model and opens the model sheet', (
    t,
  ) async {
    await r.open(t, hello: hello(), events: [session()]);
    r.event(models);
    r.event({'kind': 'model', 'model': 'opus', 'effort': 'high'});
    await t.pumpAndSettle();
    await t.tap(find.text('Spec work'));
    await t.pumpAndSettle();
    expect(find.textContaining('Opus'), findsOneWidget);
    await t.tap(find.text('Model and effort'));
    await t.pumpAndSettle();
    expect(find.text('Apply'), findsOneWidget);
  });

  testWidgets('no model row without models', (t) async {
    await sheet(t);
    expect(find.text('Model and effort'), findsNothing);
  });

  group('the project icon', () {
    Future<void> openWith(WidgetTester t, HostWindow w) async {
      await r.open(t, hello: hello(), events: [session()], win: w);
      await t.tap(find.text('Spec work'));
      await t.pumpAndSettle();
    }

    testWidgets('the sheet offers Set icon, Remove only with one', (t) async {
      await openWith(t, window(4791, '/home/u/notes'));
      expect(inSheet(find.text('Set icon')), findsOneWidget);
      expect(inSheet(find.text('Remove icon')), findsNothing);
    });

    testWidgets(
      'Set icon asks where the picture comes from, as the list does',
      (t) async {
        await openWith(t, window(4791, '/home/u/notes'));
        await t.tap(inSheet(find.text('Set icon')));
        await t.pumpAndSettle();
        expect(find.text('Gallery'), findsOneWidget);
      },
    );

    testWidgets('Remove icon deletes it on the host and asks the list again', (
      t,
    ) async {
      await openWith(
        t,
        window(4791, '/home/u/notes', icon: '0123456789abcdef'),
      );
      r.ch.onHttp = (port, m, path) async => answer(204, '');
      await t.tap(inSheet(find.text('Remove icon')));
      await t.pumpAndSettle();
      final del = r.ch.calls.singleWhere((c) => c.method == 'DELETE');
      expect(del.path, '/project-icon');
      expect(r.ch.refreshes, 1);
    });

    testWidgets('Remove icon is there when the window has an icon', (t) async {
      await openWith(
        t,
        window(4791, '/home/u/notes', icon: '0123456789abcdef'),
      );
      expect(inSheet(find.text('Remove icon')), findsOneWidget);
    });

    testWidgets('the sheet closes on the tap', (t) async {
      await openWith(t, window(4791, '/home/u/notes'));
      await t.tap(inSheet(find.text('Set icon')));
      await t.pumpAndSettle();
      expect(find.byType(WindowSheet), findsNothing);
    });

    testWidgets('a window of another folder on the port is not this one', (
      t,
    ) async {
      await openWith(t, window(4791, '/home/u/other'));
      expect(inSheet(find.text('Set icon')), findsNothing);
    });

    testWidgets('without a live tab the items do nothing', (t) async {
      await openWith(t, window(4791, '/home/u/notes'));
      r.ch.close();
      await t.pumpAndSettle();
      await t.tap(inSheet(find.text('Set icon')), warnIfMissed: false);
      await t.pumpAndSettle();
      expect(find.text('Gallery'), findsNothing);
    });
  });
}
