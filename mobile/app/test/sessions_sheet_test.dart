import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/sessions_sheet.dart';
import 'package:nb_app/ui/pick_sheet.dart';
import 'package:nb_channel/nb_channel.dart';

import 'support/fakes.dart';
import 'support/rig.dart';

const root = '/home/u/notes';
String sid(int n) => '$n' * 8;

Map<String, Object?> row(int n, String title, {bool? archived, String? cwd}) =>
    {
      'id': sid(n),
      'title': title,
      'at': DateTime.now()
          .subtract(Duration(hours: n, minutes: 1))
          .millisecondsSinceEpoch,
      'size': 1,
      'cwd': cwd ?? root,
      'archived': ?archived,
    };

Map<String, Object?> named(int n, String title) => {
  'kind': 'session',
  'id': sid(n),
  'root': root,
  'title': title,
  'model': null,
};

final own = window(
  4791,
  root,
  id: 'k',
  session: sid(1),
  agent: 'claude-aaaaaa',
);

void main() {
  late Rig r;
  late List<HostWindow> gone;
  late List<Map<String, Object?>> rows;
  setUp(() {
    r = Rig();
    gone = [];
    rows = [
      row(1, 'Plan the trip'),
      row(2, 'Pack the bags'),
      row(3, 'Old one', archived: true),
      row(4, 'Another folder', cwd: '/home/u/other'),
      row(5, ''),
    ];
  });
  tearDown(() => r.dispose());

  Future<void> sheet(
    WidgetTester t, {
    num? protocol = 47,
    List<HostWindow> others = const [],
    bool busy = false,
    bool deletes = true,
  }) async {
    await r.open(
      t,
      hello: {
        'kind': 'hello',
        'protocol': 41,
        'capabilities': {...Rig.caps(), 'deleteSession': deletes},
      },
      win: own,
      chat: own,
      others: others,
      protocol: protocol,
      onOpen: gone.add,
      events: [
        named(1, 'Plan the trip'),
        if (busy) ...[
          {'kind': 'user', 'id': 'u1', 'text': 'go', 'ts': 1},
          agent({'t': 'turn-start'}),
        ],
      ],
      settle: !busy,
    );
    r.ch.onHttp = (_, _, path) async => path.endsWith('/sessions')
        ? answer(
            200,
            jsonEncode({'current': sid(1), 'root': root, 'sessions': rows}),
          )
        : answer(404, '');
    await t.tap(find.text('Plan the trip'));
    await t.pump(const Duration(seconds: 1));
    await t.pump(const Duration(seconds: 1));
    await t.tap(find.byKey(const ValueKey('sessions')));
    await t.pump(const Duration(seconds: 1));
    await t.pump(const Duration(seconds: 1));
  }

  Finder inSheet(String s) =>
      find.descendant(of: find.byType(SessionsSheet), matching: find.text(s));

  Future<void> tap(WidgetTester t, String s) async {
    await t.tap(inSheet(s));
    await t.pump();
    await t.pump(const Duration(milliseconds: 400));
  }

  VoidCallback? press(WidgetTester t, String label) => t
      .widget<ButtonStyleButton>(
        find.ancestor(
          of: inSheet(label),
          matching: find.bySubtype<ButtonStyleButton>(),
        ),
      )
      .onPressed;

  testWidgets(
    'this folder\'s sessions, not the archived; the open one marked',
    (t) async {
      await sheet(t);
      expect(
        [for (final w in t.widgetList<PickRow>(find.byType(PickRow))) w.label],
        [
          '+ New session',
          'Plan the trip',
          'Pack the bags',
          'untitled',
          'Show archive (1)',
        ],
      );
      expect(
        [
          for (final w in t.widgetList<PickRow>(find.byType(PickRow)))
            if (w.selected) w.label,
        ],
        ['Plan the trip'],
      );
      expect(find.byType(TextField).hitTestable(), findsNothing);
      await tap(t, 'Plan the trip');
      await t.pumpAndSettle();
      expect(find.byType(SessionsSheet), findsNothing);
      expect(r.sent, isEmpty);
    },
  );

  testWidgets('In this chat switches the agent; the header says so meanwhile', (
    t,
  ) async {
    await sheet(t);
    await tap(t, 'Pack the bags');
    expect(inSheet('Open session “Pack the bags”?'), findsOneWidget);
    await tap(t, 'In this chat');
    await t.pumpAndSettle();
    expect(find.byType(SessionsSheet), findsNothing);
    expect(r.sent.single, {'type': 'switch', 'id': sid(2), 'dir': root});
    expect(find.text('switching…'), findsOneWidget);
    r.event({'kind': 'replay', 'events': <Object>[]});
    r.event(named(2, 'Pack the bags'));
    await t.pumpAndSettle();
    expect(find.text('switching…'), findsNothing);
    expect(find.text('Pack the bags'), findsOneWidget);
  });

  testWidgets('a refused switch is said and the chat stays', (t) async {
    await sheet(t);
    await tap(t, '+ New session');
    await tap(t, 'In this chat');
    await t.pumpAndSettle();
    expect(r.sent.single, {'type': 'switch', 'id': null, 'dir': root});
    r.event({
      'kind': 'server-error',
      'where': 'switch',
      'message': 'the agent is busy',
    });
    await t.pumpAndSettle();
    expect(find.text('Could not switch: the agent is busy'), findsOneWidget);
    expect(find.text('switching…'), findsNothing);
  });

  testWidgets('In a new chat opens one more agent and goes to it', (t) async {
    await sheet(t);
    final gate = Completer<AgentAddress>();
    r.ch.onOpenBeside = (_, _) => gate.future;
    await tap(t, '+ New session');
    await tap(t, 'In a new chat');
    expect(inSheet('Starting…'), findsOneWidget);
    expect(press(t, 'In this chat'), isNull);
    gate.complete(const AgentAddress(4791, 'claude-bbbbbb'));
    await t.pump();
    expect(gone, isEmpty, reason: 'not listed yet');
    final made = window(4791, root, id: 'k:b', agent: 'claude-bbbbbb');
    r.ch.push([own, made]);
    await t.pumpAndSettle();
    expect(r.ch.besides.single.$2, isNull);
    expect(gone, [made]);
    expect(r.sent, isEmpty, reason: 'this chat keeps its session');
  });

  testWidgets('a new chat that does not open says so and can be asked again', (
    t,
  ) async {
    await sheet(t);
    await tap(t, 'Pack the bags');
    await tap(t, 'In a new chat');
    await t.pumpAndSettle();
    expect(r.ch.besides.single.$2, sid(2));
    expect(inSheet('Could not open notes on the computer.'), findsOneWidget);
    expect(press(t, 'In a new chat'), isNotNull);
    expect(gone, isEmpty);
  });

  testWidgets('while the agent works only a new chat is offered', (t) async {
    await sheet(t, busy: true);
    await tap(t, 'Pack the bags');
    expect(inSheet('agent is working…'), findsOneWidget);
    expect(press(t, 'In this chat'), isNull);
    expect(press(t, 'In a new chat'), isNotNull);
  });

  testWidgets('a session another chat has open goes to that chat', (t) async {
    final other = window(
      4791,
      root,
      id: 'k:b',
      session: sid(2),
      agent: 'claude-bbbbbb',
    );
    await sheet(t, others: [other]);
    expect(inSheet('2 hours ago · open now'), findsOneWidget);
    await tap(t, 'Pack the bags');
    expect(gone, [other]);
    expect(r.sent, isEmpty);
  });

  testWidgets('an older computer opens sessions in this chat only', (t) async {
    await sheet(t, protocol: null);
    await tap(t, 'Pack the bags');
    expect(inSheet('In a new chat'), findsNothing);
    expect(press(t, 'In this chat'), isNotNull);
  });

  group('a row\'s menu', () {
    /// What the phone asked the computer to do, and what it answers.
    List<String> posts() => [
      for (final c in r.ch.calls)
        if (c.method == 'POST') '${c.path} ${utf8.decode(c.body)}',
    ];
    void answers(int status, String body) {
      final list = r.ch.onHttp!;
      r.ch.onHttp = (port, method, path) async =>
          method == 'POST' ? answer(status, body) : list(port, method, path);
    }

    Future<void> menu(WidgetTester t, int n) async {
      await t.tap(
        find.descendant(
          of: find.byKey(ValueKey('session-${sid(n)}')),
          matching: find.byIcon(Icons.more_vert),
        ),
      );
      await t.pumpAndSettle();
    }

    testWidgets('renames; the list is read again', (t) async {
      await sheet(t);
      await menu(t, 2);
      await t.tap(find.text('Rename'));
      await t.pumpAndSettle();
      final field = find.byType(TextField).hitTestable();
      expect(t.widget<TextField>(field).controller!.text, 'Pack the bags');
      await t.enterText(field, '  ');
      await t.pump();
      expect(
        t.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      await t.enterText(field, ' Pack light ');
      await t.pump();
      answers(200, 'ok');
      rows[1]['title'] = 'Pack light';
      await t.tap(find.text('Save'));
      await t.pumpAndSettle();
      expect(posts(), [
        '/a/claude-aaaaaa/sessions/rename {"id":"${sid(2)}","title":"Pack light"}',
      ]);
      expect(inSheet('Pack light'), findsOneWidget);
      expect(find.text('Save'), findsNothing);
    });

    testWidgets('archives, and restores from the archive', (t) async {
      await sheet(t);
      await menu(t, 2);
      answers(200, 'ok');
      rows[1]['archived'] = true;
      await t.tap(find.text('Archive'));
      await t.pumpAndSettle();
      expect(inSheet('Pack the bags'), findsNothing);
      await t.tap(inSheet('Show archive (2)'));
      await t.pumpAndSettle();
      expect(inSheet('Old one'), findsOneWidget);
      await menu(t, 2);
      expect(find.text('Archive'), findsNothing);
      rows[1].remove('archived');
      await t.tap(find.text('Restore'));
      await t.pumpAndSettle();
      expect(posts(), [
        '/a/claude-aaaaaa/sessions/archive {"id":"${sid(2)}","archived":true}',
        '/a/claude-aaaaaa/sessions/archive {"id":"${sid(2)}","archived":false}',
      ]);
      expect(inSheet('Hide archive'), findsOneWidget);
    });

    testWidgets('deletes after a question', (t) async {
      await sheet(t);
      await menu(t, 2);
      await t.tap(find.text('Delete'));
      await t.pumpAndSettle();
      expect(find.text('Delete session “Pack the bags”?'), findsOneWidget);
      expect(posts(), isEmpty);
      answers(404, 'no such session'); // deleted elsewhere meanwhile
      rows.removeAt(1);
      await t.tap(find.byType(FilledButton));
      await t.pumpAndSettle();
      expect(posts(), ['/a/claude-aaaaaa/sessions/delete {"id":"${sid(2)}"}']);
      expect(inSheet('Pack the bags'), findsNothing);
    });

    testWidgets('a refusal is said and can be tried again', (t) async {
      await sheet(t);
      await menu(t, 2);
      answers(409, 'open by a neighbour');
      await t.tap(find.text('Archive'));
      await t.pumpAndSettle();
      expect(find.textContaining('open by a neighbour'), findsOneWidget);
      await t.tap(find.text('Delete'));
      await t.pumpAndSettle();
      expect(find.textContaining('neighbour'), findsNothing);
      await t.tap(find.byType(FilledButton));
      await t.pumpAndSettle();
      expect(find.textContaining('open by a neighbour'), findsOneWidget);
      expect(
        t.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNotNull,
      );
    });

    testWidgets('an open one is only renamed, by the agent that has it', (
      t,
    ) async {
      final other = window(
        4791,
        root,
        id: 'k:b',
        session: sid(2),
        agent: 'claude-bbbbbb',
      );
      await sheet(t, others: [other]);
      for (final n in [1, 2]) {
        await menu(t, n);
        expect(find.text('Save'), findsOneWidget);
        expect(find.text('Archive'), findsNothing);
        if (n == 1) await t.tap(find.byTooltip('Cancel'));
        await t.pumpAndSettle();
      }
      answers(200, 'ok');
      await t.enterText(find.byType(TextField).hitTestable(), 'Bags');
      await t.pump();
      await t.tap(find.text('Save'));
      await t.pumpAndSettle();
      expect(posts().single, startsWith('/a/claude-bbbbbb/sessions/rename '));
    });

    testWidgets('no Delete for an agent that cannot', (t) async {
      await sheet(t, deletes: false);
      await menu(t, 2);
      expect(find.text('Archive'), findsOneWidget);
      expect(find.text('Delete'), findsNothing);
    });
  });

  testWidgets('a long list is searched by title', (t) async {
    rows = [for (var i = 1; i < 10; i++) row(i, 'Topic $i')];
    await sheet(t);
    await t.enterText(
      find.descendant(
        of: find.byType(SessionsSheet),
        matching: find.byType(TextField),
      ),
      'topic 7',
    );
    await t.pumpAndSettle();
    expect(
      [for (final w in t.widgetList<PickRow>(find.byType(PickRow))) w.label],
      ['Topic 7'],
    );
  });
}
