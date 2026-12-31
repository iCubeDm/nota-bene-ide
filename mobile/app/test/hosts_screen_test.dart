import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/ui/paper.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:nb_app/home.dart';
import 'package:nb_app/notify/visible.dart';
import 'package:nb_app/hosts/hosts_screen.dart' show rowTime;
import 'package:nb_app/hosts/host_link.dart';
import 'package:nb_app/main.dart';
import 'package:nb_app/store/folds.dart';
import 'package:nb_app/store/hosts.dart';
import 'package:nb_app/theme.dart';
import 'package:nb_app/store/unread.dart';
import 'package:nb_app/store/vault.dart';
import 'package:nb_app/store/project_icons.dart';
import 'package:nb_channel/nb_channel.dart';
import 'package:nb_protocol/nb_protocol.dart' show ProfileTag;

import 'support/fakes.dart';

final a = b64u(List.filled(32, 1)), b = b64u(List.filled(32, 2));

PairedHost paired(String id, String label) => PairedHost(
  id: id,
  relay: Uri.parse('wss://relay.example.com'),
  label: label,
  pairedAt: DateTime(2026),
);

void main() {
  late Identity id;
  late Hosts hosts;
  late FakeFactory f;
  late Unread unread;
  late Folds folds;
  final now = DateTime(2026, 11, 9, 15, 30);

  setUpAll(() => initializeDateFormatting('en'));

  setUp(() async {
    unread = Unread();
    final v = MemoryVault();
    id = await Identity.load(v);
    hosts = await Hosts.load(v);
    folds = await Folds.load(v);
    f = FakeFactory();
  });

  Future<Links> pump(
    WidgetTester t, {
    List<String>? opened,
    Stream<ChatPlace>? tapped,
  }) async {
    final links = Links(
      hosts,
      f.factory,
      id,
      sleep: (_) => Completer<void>().future,
    );
    await t.pumpWidget(
      NbApp(
        home: Home(
          hosts: hosts,
          icons: ProjectIcons(),
          folds: folds,
          unread: unread,
          clock: () => now,
          links: links,
          onPair: () {},
          opened: tapped,
          chat: (hostId, w) {
            opened?.add('$hostId ${w.port}');
            return Scaffold(body: Text('chat ${w.root}'));
          },
        ),
      ),
    );
    await t.pumpAndSettle();
    return links;
  }

  testWidgets('the last row keeps clear of the navigation bar', (t) async {
    t.view.devicePixelRatio = 1;
    t.view.padding = const FakeViewPadding(bottom: 48);
    addTearDown(t.view.reset);
    await hosts.add(paired(a, 'laptop'));
    f.results.add(FakeChannel([window(4791, '/home/u/notes')]));
    final links = await pump(t);
    final list = t.widget<ListView>(find.byType(ListView).first);
    expect(list.padding, const EdgeInsets.only(bottom: 56));
    links.dispose();
  });

  testWidgets('no hosts: an empty state with Pair a host', (t) async {
    final links = await pump(t);
    expect(find.text('Pair a host'), findsWidgets);
    links.dispose();
  });

  testWidgets(
    'the screen groups windows by host and shows an offline host as offline',
    (t) async {
      await hosts.add(paired(a, 'laptop'));
      await hosts.add(paired(b, 'desktop'));
      f.results
        ..add(
          FakeChannel([
            window(
              4791,
              '/home/u/notes',
              title: 'Plan',
              model: 'opus',
              busy: true,
            ),
            window(4792, '/home/u/site'),
          ]),
        )
        ..add(ChannelError('no answer'));
      final links = await pump(t);
      expect(find.text('laptop'), findsOneWidget);
      expect(find.text('desktop'), findsOneWidget);
      expect(find.text('Plan'), findsOneWidget);
      expect(find.text('notes'), findsOneWidget);
      expect(find.text('site'), findsOneWidget);
      expect(find.textContaining('Offline'), findsOneWidget);
      links.dispose();
    },
  );

  group('a project and its sessions (issue 951)', () {
    const root = '/home/u/notes';
    final lead = window(
      4791,
      root,
      id: 'k',
      title: 'Lead',
      session: 's1',
      agent: 'claude-aaaaaa',
    );
    final second = window(
      4791,
      root,
      id: 'k:b',
      title: 'Second',
      session: 's2',
      agent: 'claude-bbbbbb',
    );
    final site = window(
      4791,
      '/home/u/site',
      id: 's',
      title: 'Site',
      session: 's9',
      agent: 'claude-cccccc',
    );
    Map<String, Object?> row(
      String id,
      String title,
      int hours, {
      bool? archived,
    }) => {
      'id': id,
      'title': title,
      'at': now.subtract(Duration(hours: hours)).millisecondsSinceEpoch,
      'size': 1,
      'cwd': root,
      'archived': ?archived,
    };
    late List<Map<String, Object?>> rows;
    late FakeChannel ch;
    setUp(
      () => rows = [
        row('s1', 'Lead', 1),
        row('s2', 'Second', 2),
        row('s3', 'Third', 3),
        row('s4', 'Hidden', 4, archived: true),
        {...row('s5', 'Elsewhere', 4), 'cwd': '/home/u/other'},
      ],
    );

    Future<Links> tree(
      WidgetTester t,
      List<HostWindow> ws, {
      num? protocol = 47,
      List<String>? opened,
    }) async {
      await hosts.add(paired(a, 'laptop'));
      ch = FakeChannel(ws)
        ..protocol = protocol
        ..onHttp = (_, _, path) async => path.endsWith('/sessions')
            ? answer(
                200,
                jsonEncode({'current': 's1', 'root': root, 'sessions': rows}),
              )
            : answer(404, '');
      f.results.add(ch);
      return pump(t, opened: opened);
    }

    final arrow = find.byTooltip('Sessions of notes');

    testWidgets('one chat: the row opens it, the arrow shows the sessions', (
      t,
    ) async {
      final opened = <String>[];
      final links = await tree(t, [lead, site], opened: opened);
      expect(find.text('+ New session'), findsNothing);
      expect(ch.requests, isEmpty, reason: 'read only once unfolded');
      await t.tap(arrow);
      await t.pumpAndSettle();
      expect(find.text('Third'), findsOneWidget);
      expect(find.text('12:30'), findsOneWidget);
      expect(find.text('Hidden'), findsNothing);
      expect(find.text('Elsewhere'), findsNothing);
      expect(find.text('Lead'), findsOneWidget, reason: 'the open chat, once');
      expect(find.text(root), findsOneWidget);
      double y(String s) => t.getTopLeft(find.text(s)).dy;
      expect(
        [y('notes'), y('Lead'), y('Third'), y('+ New session'), y('site')],
        [y('notes'), y('Lead'), y('Third'), y('+ New session'), y('site')]
          ..sort(),
      );
      await t.tap(arrow);
      await t.pumpAndSettle();
      expect(find.text('Third'), findsNothing);
      await t.tap(find.text('notes'));
      await t.pumpAndSettle();
      expect(opened, ['$a 4791']);
      links.dispose();
    });

    testWidgets('several chats are unfolded; folded, the row sums them up', (
      t,
    ) async {
      HostWindow with_(HostWindow w, int unseen, int hours, String said) =>
          HostWindow(
            id: w.id,
            port: w.port,
            provider: w.provider,
            root: w.root,
            title: w.title,
            session: w.session,
            agent: w.agent,
            replies: 9,
            unseen: unseen,
            last: LastMessage(
              role: LastMessageRole.assistant,
              text: said,
              at: now.subtract(Duration(hours: hours)).millisecondsSinceEpoch,
            ),
          );
      final opened = <String>[];
      // site lies between them: they stay together all the same
      final links = await tree(t, [
        with_(lead, 2, 5, 'older'),
        site,
        with_(second, 1, 1, 'newest'),
      ], opened: opened);
      expect(find.text('older'), findsOneWidget);
      expect(find.text('newest'), findsOneWidget);
      expect(find.text('3'), findsNothing);
      await t.tap(find.text('notes'));
      await t.pumpAndSettle();
      expect(opened, isEmpty, reason: 'which one is not said');
      expect(find.text('Second: newest'), findsOneWidget);
      expect(find.text('3'), findsOneWidget);
      expect(find.text('older'), findsNothing);
      await t.tap(find.text('notes'));
      await t.pumpAndSettle();
      await t.tap(find.text('Second'));
      await t.pumpAndSettle();
      expect(hosts.lastChat, '$a k:b');
      links.dispose();
    });

    testWidgets('an earlier session opens as a chat of its own', (t) async {
      final links = await tree(t, [lead]);
      await t.tap(arrow);
      await t.pumpAndSettle();
      final gate = Completer<AgentAddress>();
      ch.onOpenBeside = (_, _) => gate.future;
      await t.tap(find.text('Third'));
      await t.pump();
      expect(find.text('Starting…'), findsOneWidget);
      await t.tap(find.text('+ New session'));
      await t.pump();
      expect(ch.besides.map((b) => b.$2), ['s3'], reason: 'one at a time');
      ch.push([
        lead,
        window(4791, root, id: 'k:b', session: 's3', agent: 'claude-bbbbbb'),
      ]);
      gate.complete(const AgentAddress(4791, 'claude-bbbbbb'));
      await t.pumpAndSettle();
      expect(hosts.lastChat, '$a k:b');
      links.dispose();
    });

    testWidgets('a new one that does not open says so and can be tried again', (
      t,
    ) async {
      final links = await tree(t, [lead]);
      await t.tap(arrow);
      await t.pumpAndSettle();
      await t.tap(find.text('+ New session'));
      await t.pumpAndSettle();
      expect(ch.besides.map((b) => b.$2), [null]);
      expect(
        find.text('Could not open notes on the computer.'),
        findsOneWidget,
      );
      expect(find.text('Starting…'), findsNothing);
      links.dispose();
    });

    testWidgets('a long press archives an earlier session', (t) async {
      final links = await tree(t, [lead]);
      await t.tap(arrow);
      await t.pumpAndSettle();
      await t.longPress(find.text('Third'));
      await t.pumpAndSettle();
      expect(find.text('Rename'), findsOneWidget);
      expect(find.text('Delete'), findsOneWidget);
      final list = ch.onHttp!;
      ch.onHttp = (port, method, path) async =>
          method == 'POST' ? answer(200, 'ok') : list(port, method, path);
      rows[2]['archived'] = true;
      await t.tap(find.text('Archive'));
      await t.pumpAndSettle();
      final sent = ch.calls.singleWhere((c) => c.method == 'POST');
      expect(sent.path, endsWith('/sessions/archive'));
      expect(jsonDecode(utf8.decode(sent.body)), {
        'id': 's3',
        'archived': true,
      });
      expect(find.text('Third'), findsNothing);
      links.dispose();
    });

    testWidgets('a long press renames an open chat', (t) async {
      final links = await tree(t, [lead]);
      await t.tap(arrow);
      await t.pumpAndSettle();
      await t.longPress(find.text('Lead'));
      await t.pumpAndSettle();
      await t.tap(find.text('Rename'));
      await t.pumpAndSettle();
      ch.onHttp = (_, _, _) async => answer(200, 'ok');
      await t.enterText(find.byType(TextField), 'Leads');
      await t.pump();
      await t.tap(find.text('Save'));
      await t.pumpAndSettle();
      final sent = ch.calls.singleWhere((c) => c.method == 'POST');
      expect(jsonDecode(utf8.decode(sent.body)), {
        'id': 's1',
        'title': 'Leads',
      });
      links.dispose();
    });

    testWidgets('three earlier ones, then all', (t) async {
      rows = [for (var i = 1; i < 10; i++) row('s$i', 'Topic $i', i)];
      final links = await tree(t, [lead]);
      await t.tap(arrow);
      await t.pumpAndSettle();
      expect(find.text('Topic 4'), findsOneWidget);
      expect(find.text('Topic 5'), findsNothing);
      await t.tap(find.text('Show all (8)'));
      await t.pumpAndSettle();
      expect(find.text('Topic 9'), findsOneWidget);
      links.dispose();
    });

    testWidgets('sessions that cannot be read say so; a tap reads them again', (
      t,
    ) async {
      final links = await tree(t, [lead]);
      final good = ch.onHttp;
      ch.onHttp = (_, _, _) async => answer(500, '');
      await t.tap(arrow);
      await t.pumpAndSettle();
      ch.onHttp = good;
      await t.tap(find.text('Could not load sessions'));
      await t.pumpAndSettle();
      expect(find.text('Third'), findsOneWidget);
      expect(find.text('Could not load sessions'), findsNothing);
      links.dispose();
    });

    testWidgets('an older computer: only its open chats unfold', (t) async {
      final links = await tree(t, [lead, second, site], protocol: null);
      expect(arrow, findsOneWidget);
      expect(find.byTooltip('Sessions of site'), findsNothing);
      expect(find.text('Second'), findsOneWidget);
      expect(find.text('+ New session'), findsNothing);
      expect(ch.requests, isEmpty);
      links.dispose();
    });

    testWidgets('what was folded stays so for the next start', (t) async {
      final v = MemoryVault();
      folds = await Folds.load(v);
      final links = await tree(t, [lead, second]);
      await t.tap(arrow);
      await t.pumpAndSettle();
      expect(find.text('Second'), findsNothing);
      expect((await Folds.load(v)).open('$a $root', orElse: true), isFalse);
      links.dispose();
    });
  });

  // the web's paper card (.nb-card), one per computer: its name and its windows on it, the paper between
  testWidgets('each computer\'s windows lie on a paper card of its own', (
    t,
  ) async {
    await hosts.add(paired(a, 'laptop'));
    await hosts.add(paired(b, 'desktop'));
    f.results.add(FakeChannel([window(4791, '/home/u/notes')]));
    f.results.add(FakeChannel([window(4792, '/home/u/music')]));
    final links = await pump(t);
    final one = find.byKey(ValueKey('host-card-$a'));
    final two = find.byKey(ValueKey('host-card-$b'));
    expect(find.descendant(of: one, matching: find.text('laptop')), findsOne);
    expect(
      find.descendant(of: one, matching: find.textContaining('notes')),
      findsOne,
    );
    expect(
      find.descendant(of: two, matching: find.textContaining('music')),
      findsOne,
    );
    final c = Theme.of(t.element(one)).extension<NbColors>()!;
    expect(
      t.widget<PaperCard>(one).first && t.widget<PaperCard>(one).last,
      isTrue,
    );
    // the card's colour inside a rim of the soft border, rounded 12
    final rim =
        t
                .widget<Container>(
                  find
                      .descendant(of: one, matching: find.byType(Container))
                      .first,
                )
                .decoration
            as BoxDecoration;
    expect(rim.color, c.borderSoft);
    expect(rim.borderRadius, BorderRadius.circular(12));
    expect(
      t
          .widget<Material>(
            find.descendant(of: one, matching: find.byType(Material)).first,
          )
          .color,
      c.card,
    );
    // the paper shows between the cards, no line
    Rect sheet(Finder card) => t.getRect(
      find.descendant(of: card, matching: find.byType(DecoratedBox)).first,
    );
    expect(sheet(two).top, greaterThan(sheet(one).bottom));
    expect(find.byType(Divider), findsNothing);
    // a tap inks the card, not the Scaffold's Material under the paper
    expect(
      find.descendant(
        of: one,
        matching: find.ancestor(
          of: find.textContaining('notes'),
          matching: find.byType(Material),
        ),
      ),
      findsWidgets,
    );
    links.dispose();
  });

  testWidgets('tapping a window opens its chat', (t) async {
    await hosts.add(paired(a, 'laptop'));
    f.results.add(FakeChannel([window(4791, '/home/u/notes')]));
    final opened = <String>[];
    final links = await pump(t, opened: opened);
    await t.tap(find.textContaining('notes'));
    await t.pumpAndSettle();
    expect(opened, ['$a 4791']);
    expect(hosts.lastChat, '$a port:4791');
    links.dispose();
  });

  testWidgets('a host that revoked this phone says so and offers Forget', (
    t,
  ) async {
    await hosts.add(paired(a, 'laptop'));
    f.results.add(ChannelError('closed', relayCode: 4403));
    final links = await pump(t);
    expect(find.textContaining('no longer paired'), findsOneWidget);
    await t.tap(find.text('Forget'));
    await t.pumpAndSettle();
    expect(hosts.all, isEmpty);
    links.dispose();
  });

  testWidgets(
    'Home opens the last chat only when its host is online and lists it',
    (t) async {
      await hosts.add(paired(a, 'laptop'));
      await hosts.setLastChat('$a claude:0123456789abcdef');
      f.results.add(
        FakeChannel([
          window(4791, '/home/u/web', id: 'claude:fedcba9876543210'),
          window(4792, '/home/u/notes', id: 'claude:0123456789abcdef'),
        ]),
      );
      final opened = <String>[];
      final links = await pump(t, opened: opened);
      expect(opened, ['$a 4792']);
      expect(find.text('chat /home/u/notes'), findsOneWidget);
      links.dispose();
    },
  );

  testWidgets(
    'the last chat saved before window ids (`host port root`) is found by port and folder and saved anew',
    (t) async {
      await hosts.add(paired(a, 'laptop'));
      await hosts.setLastChat('$a 4791 /home/u/my notes');
      f.results.add(
        FakeChannel([
          window(4791, '/home/u/my notes', id: 'claude:0123456789abcdef'),
        ]),
      );
      final opened = <String>[];
      final links = await pump(t, opened: opened);
      expect(opened, ['$a 4791']);
      expect(hosts.lastChat, '$a claude:0123456789abcdef');
      links.dispose();
    },
  );

  testWidgets('a tapped notification opens its chat, over another open chat', (
    t,
  ) async {
    await hosts.add(paired(a, 'laptop'));
    await hosts.setLastChat('$a 4791 /home/u/notes');
    f.results.add(
      FakeChannel([window(4791, '/home/u/notes'), window(4792, '/home/u/web')]),
    );
    final opened = <String>[];
    final tapped = StreamController<ChatPlace>();
    final links = await pump(t, opened: opened, tapped: tapped.stream);
    expect(find.text('chat /home/u/notes'), findsOneWidget);
    tapped.add((hostId: a, window: 'port:4792'));
    await t.pumpAndSettle();
    expect(opened, ['$a 4791', '$a 4792']);
    expect(find.text('chat /home/u/web'), findsOneWidget);
    expect(find.text('chat /home/u/notes'), findsNothing);
    expect(hosts.lastChat, '$a port:4792');
    await tapped.close();
    links.dispose();
  });

  testWidgets('Home stays on the list when the last chat is gone', (t) async {
    await hosts.add(paired(a, 'laptop'));
    await hosts.setLastChat('$a 4799 /home/u/old');
    f.results.add(FakeChannel([window(4791, '/home/u/notes')]));
    final opened = <String>[];
    final links = await pump(t, opened: opened);
    expect(opened, isEmpty);
    expect(find.textContaining('notes'), findsOneWidget);
    links.dispose();
  });

  HostWindow full({
    bool pending = false,
    LastMessageRole role = LastMessageRole.assistant,
    int replies = 5,
    int? unseen = 3,
    DateTime? at,
  }) => HostWindow(
    port: 4791,
    provider: AgentProvider.claude,
    root: '/home/u/notes',
    title: 'Plan',
    session: 's1',
    model: 'opus',
    busy: true,
    pending: pending,
    replies: replies,
    unseen: unseen,
    last: LastMessage(
      role: role,
      text: 'Done, see the diff',
      at: (at ?? now).millisecondsSinceEpoch,
    ),
  );

  Future<Links> pumpOne(WidgetTester t, HostWindow w) async {
    await hosts.add(paired(a, 'laptop'));
    f.results.add(FakeChannel([w]));
    return pump(t);
  }

  testWidgets(
    'a row shows the folder, time, the session before the last text, count',
    (t) async {
      final links = await pumpOne(t, full());
      expect(find.text('notes'), findsOneWidget);
      expect(find.text('15:30'), findsOneWidget);
      expect(find.text('Plan: Done, see the diff'), findsOneWidget);
      expect(find.text('3'), findsOneWidget);
      expect(find.text('!'), findsNothing);
      expect(find.text('C'), findsOneWidget);
      // the model is in the chat's header, not in the list
      expect(find.textContaining('opus'), findsNothing);
      links.dispose();
    },
  );

  testWidgets('a row is roomy: two lines, a 54 px avatar, 17 px title', (
    t,
  ) async {
    final links = await pumpOne(t, full());
    final row = find.byKey(const ValueKey('dim-4791'));
    expect(t.getSize(row).height, inInclusiveRange(72, 80));
    expect(
      t.getSize(
        find
            .ancestor(of: find.text('C'), matching: find.byType(SizedBox))
            .first,
      ),
      const Size.square(54),
    );
    expect(t.widget<Text>(find.text('notes')).style?.fontSize, 17);
    links.dispose();
  });

  testWidgets('a last without a time shows its text and no time', (t) async {
    final w = HostWindow(
      port: 4791,
      provider: AgentProvider.claude,
      root: '/home/u/notes',
      title: 'Plan',
      session: 's1',
      replies: 2,
      last: LastMessage(
        role: LastMessageRole.assistant,
        text: 'Restored reply',
      ),
    );
    final links = await pumpOne(t, w);
    expect(find.text('Plan: Restored reply'), findsOneWidget);
    expect(find.textContaining('1970'), findsNothing);
    expect(find.text('01.01'), findsNothing);
    expect(find.text('1.01'), findsNothing);
    links.dispose();
  });

  testWidgets('a waiting window shows ! instead of the count', (t) async {
    final links = await pumpOne(t, full(pending: true));
    expect(find.text('!'), findsOneWidget);
    expect(find.text('3'), findsNothing);
    links.dispose();
  });

  testWidgets('a user message is prefixed with You', (t) async {
    final links = await pumpOne(t, full(role: LastMessageRole.user));
    expect(find.text('Plan: You: Done, see the diff'), findsOneWidget);
    links.dispose();
  });

  testWidgets('a window without the new fields shows no preview or badge', (
    t,
  ) async {
    await hosts.add(paired(a, 'laptop'));
    f.results.add(FakeChannel([window(4791, '/home/u/notes')]));
    final links = await pump(t);
    expect(find.text('untitled'), findsOneWidget);
    expect(find.text('!'), findsNothing);
    expect(find.textContaining('You:'), findsNothing);
    expect(find.textContaining('notes'), findsOneWidget);
    links.dispose();
  });

  test('older messages show the weekday, then the date', () {
    expect(rowTime(DateTime(2026, 11, 6, 9), now, 'en'), 'Fri');
    expect(rowTime(DateTime(2026, 10, 20, 9), now, 'en'), '20.10');
    expect(rowTime(DateTime(2026, 11, 9, 8, 5), now, 'en'), '08:05');
  });

  testWidgets('issue 174: the badge is the window\'s unseen count', (t) async {
    final links = await pumpOne(t, full(unseen: 0));
    expect(find.text('3'), findsNothing, reason: 'read on another client');
    expect(find.text('5'), findsNothing);
    links.dispose();
  });

  testWidgets(
    'long-press, Mark read tells the window (issue 174) and clears the count until a new reply',
    (t) async {
      await hosts.add(paired(a, 'laptop'));
      // an older computer: no such route; the count stays cleared on the phone
      final ch = FakeChannel([full()])
        ..onHttp = (port, method, path) async => (
          status: 404,
          headers: const <String, String>{},
          body: Uint8List(0),
        );
      f.results.add(ch);
      final links = await pump(t);
      expect(find.text('3'), findsOneWidget);
      await t.longPress(find.text('notes'));
      await t.pumpAndSettle();
      expect(find.text('Open'), findsOneWidget);
      await t.tap(find.text('Mark read'));
      await t.pumpAndSettle();
      expect(find.text('3'), findsNothing);
      final call = ch.calls.single;
      expect((call.method, call.path), ('POST', '/seen'));
      expect(jsonDecode(utf8.decode(call.body)), {'session': 's1'});
      ch.push([full()]);
      await t.pumpAndSettle();
      expect(find.text('3'), findsNothing, reason: 'the same replies');
      ch.push([full(replies: 6, unseen: 4)]);
      await t.pumpAndSettle();
      expect(find.text('4'), findsOneWidget);
      links.dispose();
    },
  );

  testWidgets('long-press, Open opens the chat', (t) async {
    await hosts.add(paired(a, 'laptop'));
    f.results.add(FakeChannel([full()]));
    final opened = <String>[];
    final links = await pump(t, opened: opened);
    await t.longPress(find.text('notes'));
    await t.pumpAndSettle();
    await t.tap(find.text('Open'));
    await t.pumpAndSettle();
    expect(opened, ['$a 4791']);
    links.dispose();
  });

  group('Close this agent (issue 949)', () {
    HostWindow agent() => window(
      4791,
      '/p',
      title: 'Plan',
      session: 's1',
      agent: 'claude-aaaaaa',
    );
    Future<Links> menu(WidgetTester t, FakeChannel ch) async {
      await hosts.add(paired(a, 'laptop'));
      f.results.add(ch);
      final links = await pump(t);
      await t.longPress(find.text('Plan'));
      await t.pumpAndSettle();
      return links;
    }

    testWidgets('asked first, then the computer closes it; a refusal is said', (
      t,
    ) async {
      final ch = FakeChannel([agent()])..protocol = 47;
      final links = await menu(t, ch);
      await t.tap(find.text('Close this agent'));
      await t.pumpAndSettle();
      expect(
        find.text('Claude · Plan stops; its session stays in Sessions.'),
        findsOneWidget,
      );
      await t.tap(find.text('Cancel'));
      await t.pumpAndSettle();
      expect(ch.closes, isEmpty);
      ch.closeFails = true;
      await t.longPress(find.text('Plan'));
      await t.pumpAndSettle();
      await t.tap(find.text('Close this agent'));
      await t.pumpAndSettle();
      await t.tap(find.text('Close this agent'));
      await t.pumpAndSettle();
      expect(ch.closes.single.agent, 'claude-aaaaaa');
      expect(find.text('Could not stop: window not answering'), findsOneWidget);
      links.dispose();
    });

    testWidgets('an older computer cannot: not offered', (t) async {
      final links = await menu(t, FakeChannel([agent()]));
      expect(find.text('Mark read'), findsOneWidget);
      expect(find.text('Close this agent'), findsNothing);
      links.dispose();
    });
  });

  testWidgets('an offline host keeps its rows, dimmed, with when it was seen', (
    t,
  ) async {
    await hosts.add(paired(a, 'laptop'));
    final ch = FakeChannel([full()]);
    f.results.add(ch);
    // the link runs in the real zone: a dropped channel is noticed by its timers, not by pumping
    final links = (await t.runAsync(() async {
      final l = Links(
        hosts,
        f.factory,
        id,
        sleep: (_) => Completer<void>().future,
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      return l;
    }))!;
    await t.pumpWidget(
      NbApp(
        home: Home(
          hosts: hosts,
          icons: ProjectIcons(),
          folds: folds,
          unread: unread,
          clock: () => now,
          links: links,
          onPair: () {},
          chat: (_, w) => const Scaffold(),
        ),
      ),
    );
    await t.pumpAndSettle();
    const key = ValueKey('dim-4791');
    expect(t.widget<Opacity>(find.byKey(key)).opacity, 1);
    await t.runAsync(() async {
      ch.drop();
      await Future<void>.delayed(const Duration(milliseconds: 20));
    });
    await t.pumpAndSettle();
    expect(t.widget<Opacity>(find.byKey(key)).opacity, 0.5);
    expect(find.textContaining('Offline · seen'), findsOneWidget);
    expect(find.text('notes'), findsOneWidget);
    links.dispose();
  });

  test('LinkState has the four states', () {
    expect(LinkState.values, hasLength(4));
  });

  group('host names', () {
    testWidgets('a host that sent its computer name shows it', (t) async {
      await hosts.add(paired(a, 'notes'));
      f.results.add(FakeChannel([window(4791, '/home/u/notes')], 'studio-mac'));
      final links = await pump(t);
      expect(
        find.text('studio-mac'),
        findsOneWidget,
        reason: 'learned on connect',
      );
      expect(hosts.byId(a)!.computerName, 'studio-mac');
      links.dispose();
    });

    testWidgets(
      'long-press opens Rename host; Save keeps the name on this phone',
      (t) async {
        await hosts.add(paired(a, 'laptop'));
        f.results.add(
          FakeChannel([window(4791, '/home/u/notes')], 'studio-mac'),
        );
        final links = await pump(t);
        await t.longPress(find.text('studio-mac'));
        await t.pumpAndSettle();
        expect(find.text('Rename host'), findsOneWidget);
        expect(
          find.text(
            'The computer calls itself studio-mac. The name is kept on this phone only.',
          ),
          findsOneWidget,
        );
        await t.enterText(find.byType(TextField), 'Desk');
        await t.tap(find.text('Save'));
        await t.pumpAndSettle();
        expect(find.text('Desk'), findsOneWidget);
        expect(hosts.byId(a)!.customName, 'Desk');
        expect(f.calls, hasLength(1), reason: 'the link was not restarted');
        await t.longPress(find.text('Desk'));
        await t.pumpAndSettle();
        expect(find.widgetWithText(TextField, 'Desk'), findsOneWidget);
        await t.tap(find.text('Reset'));
        await t.pumpAndSettle();
        expect(find.text('studio-mac'), findsOneWidget);
        expect(hosts.byId(a)!.customName, isNull);
        links.dispose();
      },
    );

    testWidgets(
      'Save without editing pins nothing: a new computer name still shows',
      (t) async {
        await hosts.add(paired(a, 'laptop'));
        f.results.add(
          FakeChannel([window(4791, '/home/u/notes')], 'studio-mac'),
        );
        final links = await pump(t);
        await t.longPress(find.text('studio-mac'));
        await t.pumpAndSettle();
        expect(t.widget<TextField>(find.byType(TextField)).maxLength, 64);
        await t.tap(find.text('Save'));
        await t.pumpAndSettle();
        expect(hosts.byId(a)!.customName, isNull);
        links.dispose();
      },
    );

    testWidgets(
      'Cancel leaves the name; a host without a computer name gets the short note',
      (t) async {
        await hosts.add(paired(a, 'laptop'));
        f.results.add(FakeChannel([window(4791, '/home/u/notes')]));
        final links = await pump(t);
        await t.longPress(find.text('laptop'));
        await t.pumpAndSettle();
        expect(
          find.text('The name is kept on this phone only.'),
          findsOneWidget,
        );
        await t.enterText(find.byType(TextField), 'Other');
        await t.tap(find.text('Cancel'));
        await t.pumpAndSettle();
        expect(find.text('laptop'), findsOneWidget);
        expect(hosts.byId(a)!.customName, isNull);
        links.dispose();
      },
    );
  });

  group('pull to refresh', () {
    testWidgets(
      'a host still connecting shows two skeleton rows, not an empty group',
      (t) async {
        await hosts.add(paired(a, 'laptop'));
        f.results.add(Completer<Channel>().future);
        final links = await pump(t);
        expect(find.text('Connecting…'), findsOneWidget);
        expect(find.byKey(const ValueKey('skeleton-row')), findsNWidgets(2));
        expect(find.text('No open windows'), findsNothing);
        links.dispose();
      },
    );

    testWidgets(
      'pulling down asks the online hosts again and reconnects the offline ones',
      (t) async {
        await hosts.add(paired(a, 'laptop'));
        await hosts.add(paired(b, 'desktop'));
        final ch = FakeChannel([window(4791, '/home/u/notes')]);
        f.results
          ..add(ch)
          ..add(ChannelError('no answer'));
        final links = await pump(t);
        f.results.add(FakeChannel([window(4792, '/home/u/site')]));
        await t.fling(find.text('laptop'), const Offset(0, 400), 1000);
        await t.pumpAndSettle();
        expect(ch.refreshes, 1);
        expect(
          f.calls,
          hasLength(3),
          reason: 'the offline host connected at once',
        );
        expect(find.text('site'), findsOneWidget);
        expect(find.byType(RefreshProgressIndicator), findsNothing);
        links.dispose();
      },
    );

    testWidgets('the indicator stays until every host answered', (t) async {
      await hosts.add(paired(a, 'laptop'));
      final ch = FakeChannel([window(4791, '/home/u/notes')])
        ..refreshGate = Completer();
      f.results.add(ch);
      final links = await pump(t);
      await t.fling(find.text('laptop'), const Offset(0, 400), 1000);
      await t.pump(const Duration(seconds: 1));
      expect(find.byType(RefreshProgressIndicator), findsOneWidget);
      ch.refreshGate!.complete();
      await t.pumpAndSettle();
      expect(find.byType(RefreshProgressIndicator), findsNothing);
      links.dispose();
    });

    testWidgets('an empty list can be pulled too', (t) async {
      await hosts.add(paired(a, 'laptop'));
      final ch = FakeChannel();
      f.results.add(ch);
      final links = await pump(t);
      await t.fling(find.text('laptop'), const Offset(0, 400), 1000);
      await t.pumpAndSettle();
      expect(ch.refreshes, 1);
      links.dispose();
    });
  });

  group('issue 750: recent folders', () {
    final site = HostRecent(
      root: '/home/u/site',
      provider: AgentProvider.codex,
      at: now.millisecondsSinceEpoch,
    );

    Future<(Links, FakeChannel, List<String>)> pumpRecent(
      WidgetTester t,
    ) async {
      await hosts.add(paired(a, 'laptop'));
      final ch = FakeChannel([window(4791, '/home/u/notes', title: 'Plan')])
        ..recent = [site];
      f.results.add(ch);
      final opened = <String>[];
      return (await pump(t, opened: opened), ch, opened);
    }

    testWidgets(
      'a host\'s recent folders show dimmed under its windows; a tap starts one and opens its chat once listed',
      (t) async {
        final (links, ch, opened) = await pumpRecent(t);
        expect(find.text('site'), findsOneWidget);
        expect(find.text('Not open'), findsOneWidget);
        expect(find.text('15:30'), findsOneWidget);
        // on the computer's card with its windows
        expect(
          find.descendant(
            of: find.byKey(ValueKey('host-card-$a')),
            matching: find.text('Not open'),
          ),
          findsOneWidget,
        );
        expect(
          t.getTopLeft(find.text('Plan')).dy <
              t.getTopLeft(find.text('site')).dy,
          isTrue,
        );
        expect(
          t
              .widget<Opacity>(
                find.byKey(const ValueKey('recent-/home/u/site')),
              )
              .opacity,
          lessThan(1),
        );
        final gate = Completer<AgentAddress>();
        ch.onOpen = (_) => gate.future;
        await t.tap(find.text('site'));
        await t.pump();
        expect(find.text('Starting…'), findsOneWidget);
        expect(ch.opens, [site]);
        // a second tap while it starts asks nothing more
        await t.tap(find.text('site'));
        await t.pump();
        expect(ch.opens, hasLength(1));
        gate.complete(const AgentAddress(4791, 'codex-s2s2s2'));
        await t.pump();
        ch.push([
          window(4791, '/home/u/notes', title: 'Plan'),
          window(
            4791,
            '/home/u/site',
            provider: AgentProvider.codex,
            agent: 'codex-s2s2s2',
            id: 'codex:0123456789abcdef',
          ),
        ], recent: []);
        await t.pumpAndSettle();
        expect(opened, ['$a 4791']);
        expect(find.text('chat /home/u/site'), findsOneWidget);
        expect(hosts.lastChat, '$a codex:0123456789abcdef');
        links.dispose();
      },
    );

    testWidgets('a folder the computer does not open says so', (t) async {
      final (links, ch, opened) = await pumpRecent(t);
      await t.tap(find.text('site'));
      await t.pumpAndSettle();
      expect(find.text('Could not open site on the computer.'), findsOneWidget);
      expect(find.text('Not open'), findsOneWidget);
      expect(opened, isEmpty);
      links.dispose();
    });

    testWidgets('an offline host\'s recent folders cannot be tapped', (
      t,
    ) async {
      final (links, ch, _) = await pumpRecent(t);
      await t.runAsync(() async {
        ch.drop();
        await Future<void>.delayed(const Duration(milliseconds: 20));
      });
      await t.pumpAndSettle();
      expect(find.text('site'), findsOneWidget);
      await t.tap(find.text('site'));
      await t.pumpAndSettle();
      expect(ch.opens, isEmpty);
      links.dispose();
    });
  });

  // profiles are per computer: they group inside its card, by name
  group('issue 776: profiles', () {
    const personal = ProfileTag(
      id: 'main',
      name: 'Personal',
      colour: '#4a7bd0',
    );
    const work = ProfileTag(id: 'k3j9x2', name: 'Work', colour: '#d0654a');
    const workThere = ProfileTag(id: 'q8w1m4', name: 'work', colour: '#d0654a');

    Future<Links> pumpTwo(WidgetTester t) async {
      await hosts.add(paired(a, 'laptop'));
      await hosts.add(paired(b, 'desktop'));
      f.results
        ..add(
          FakeChannel([
            window(4791, '/home/u/api', title: 'Api', profile: work),
            window(4792, '/home/u/notes', title: 'Notes', profile: personal),
          ]),
        )
        ..add(
          FakeChannel([
            window(4793, '/home/u/web', title: 'Web', profile: workThere),
            window(4794, '/home/u/old', title: 'Old'),
          ]),
        );
      return pump(t);
    }

    double top(WidgetTester t, String text) => t.getTopLeft(find.text(text)).dy;

    testWidgets(
      'a computer with two profiles groups them inside its card, the main profile first; another computer is not grouped',
      (t) async {
        final links = await pumpTwo(t);
        final laptop = find.byKey(ValueKey('host-card-$a'));
        final desktop = find.byKey(ValueKey('host-card-$b'));
        expect(laptop, findsOne);
        expect(desktop, findsOne);
        Finder group(String name) => find.descendant(
          of: laptop,
          matching: find.byKey(ValueKey('profile-group-$a-$name')),
        );
        expect(group('personal'), findsOne);
        expect(group('work'), findsOne);
        expect(
          find.descendant(
            of: group('work'),
            matching: find.textContaining('Api'),
          ),
          findsOne,
        );
        expect(top(t, 'Personal'), lessThan(top(t, 'Work')));
        expect(top(t, 'Notes'), lessThan(top(t, 'Api')));
        // the other computer's one profile (and an untagged window) shows no head and no strip; the same name stays apart
        expect(find.text('work'), findsNothing);
        expect(
          find.descendant(of: desktop, matching: find.textContaining('Web')),
          findsOne,
        );
        expect(top(t, 'Web'), lessThan(top(t, 'Old')));
        expect(find.byKey(const ValueKey('profile-strip')), findsNWidgets(2));
        links.dispose();
      },
    );

    testWidgets('a row never names its computer; its card does', (t) async {
      final links = await pumpTwo(t);
      final api = find.byKey(const ValueKey('dim-4791'));
      expect(
        find.descendant(of: api, matching: find.textContaining('laptop')),
        findsNothing,
      );
      expect(find.text('laptop'), findsOne);
      expect(find.text('desktop'), findsOne);
      links.dispose();
    });

    testWidgets(
      'two profiles: a computer still connecting shows two skeleton rows, one with no windows says so, each in its card',
      (t) async {
        final c = b64u(List.filled(32, 3));
        await hosts.add(paired(a, 'laptop'));
        await hosts.add(paired(b, 'desktop'));
        await hosts.add(paired(c, 'studio'));
        f.results
          ..add(
            FakeChannel([
              window(4791, '/home/u/api', title: 'Api', profile: work),
              window(4792, '/home/u/notes', title: 'Notes', profile: personal),
            ]),
          )
          ..add(FakeChannel())
          ..add(Completer<Channel>().future);
        final links = await pump(t);
        expect(find.byKey(ValueKey('profile-group-$a-work')), findsOne);
        expect(
          find.descendant(
            of: find.byKey(ValueKey('host-card-$c')),
            matching: find.byKey(const ValueKey('skeleton-row')),
          ),
          findsNWidgets(2),
        );
        expect(
          find.descendant(
            of: find.byKey(ValueKey('host-card-$b')),
            matching: find.text('No open windows'),
          ),
          findsOne,
        );
        links.dispose();
      },
    );

    testWidgets('one profile: groups by host as before', (t) async {
      await hosts.add(paired(a, 'laptop'));
      await hosts.add(paired(b, 'desktop'));
      f.results
        ..add(
          FakeChannel([
            window(4791, '/home/u/notes', title: 'Notes', profile: personal),
          ]),
        )
        ..add(
          FakeChannel([
            window(4793, '/home/u/web', title: 'Web', profile: personal),
          ]),
        );
      final links = await pump(t);
      expect(find.byKey(ValueKey('host-card-$a')), findsOne);
      expect(find.byKey(ValueKey('host-card-$b')), findsOne);
      expect(find.byKey(const ValueKey('profile-strip')), findsNothing);
      expect(find.text('Personal'), findsNothing);
      links.dispose();
    });
  });
}
