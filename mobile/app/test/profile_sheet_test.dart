import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/accounts.dart';
import 'package:nb_app/comments/strings.g.dart';
import 'package:nb_app/settings_screen.dart' show appVersion;
import 'package:nb_channel/nb_channel.dart' show HttpAnswer;
import 'package:nb_protocol/nb_protocol.dart'
    show AgentProvider, LoginRow, LoginUsage, ProfileTag;

import 'support/fakes.dart' show window;
import 'support/rig.dart';

const work = ProfileTag(id: 'k3j9x2', name: 'Work', colour: '#d0654a');
const hour = 3600000;

HttpAnswer answer(Object? v, [int status = 200]) => (
  status: status,
  headers: const <String, String>{},
  body: Uint8List.fromList(utf8.encode(jsonEncode(v))),
);

/// A `/system/profiles` answer; [old]: a server before `folders` and `claudeInUse`.
Map<String, Object?> profiles(
  int now, {
  bool old = false,
  bool canAdd = true,
}) => {
  'profiles': [
    {
      'id': 'main',
      'name': 'Personal',
      'colour': '#4a7bd0',
      'logins': <Object?>[],
      'codex': null,
    },
    {
      'id': work.id,
      'name': work.name,
      'colour': work.colour,
      'logins': [
        {
          'id': 'a',
          'name': 'ann@example.com',
          'org': 'Example Org',
          'plan': 'max',
        },
        {
          'id': 'b',
          'name': 'bob@example.com',
          'usage': {'at': now, 'h5': 100, 'h5Reset': now + hour},
        },
        {'id': 'c', 'name': 'cat@example.com', 'signedOut': true},
      ],
      'codex': {
        'current': 'x',
        'canAdd': canAdd,
        'logins': [
          {'id': 'x', 'name': 'x@example.com', 'plan': 'plus'},
          {'id': 'y', 'name': 'y@example.com'},
          {'id': 'z', 'name': 'z@example.com', 'signedOut': true},
        ],
      },
      if (!old) 'folders': 2,
      // b in use and at its limit, c in use and signed out: the first state that holds shows
      if (!old) 'claudeInUse': ['a', 'b', 'c'],
    },
  ],
};

Map<String, Object?> logins(int now) => {
  'current': 'a',
  'logins': [
    {
      'id': 'a',
      'name': 'ann@example.com',
      'org': 'Example Org',
      'plan': 'max',
      'usage': {'at': now, 'h5': 12, 'week': 40},
    },
    {'id': 'b', 'name': 'bob@example.com'},
    {'id': 'c', 'name': 'cat@example.com', 'signedOut': true},
  ],
};

void main() {
  group('accounts', () {
    const now = 1000000;
    LoginRow row({bool out = false, LoginUsage? usage}) => LoginRow(
      id: 'l',
      name: 'a@example.com',
      signedOut: out ? true : null,
      usage: usage,
    );
    const full = LoginUsage(at: now, week: 100, weekReset: now + hour);

    test('the first state that holds: signed out, limit, in use', () {
      expect(
        accountState(row(out: true, usage: full), true, now),
        AccountState.signedOut,
      );
      expect(accountState(row(usage: full), true, now), AccountState.limit);
      expect(
        accountState(
          row(
            usage: const LoginUsage(at: now, blocked: now + 1),
          ),
          false,
          now,
        ),
        AccountState.limit,
      );
      expect(accountState(row(), true, now), AccountState.inUse);
      expect(accountState(row(), false, now), isNull);
      // a full window whose reset has passed is empty again
      expect(
        accountState(
          row(usage: const LoginUsage(at: 1, h5: 100, h5Reset: now - 1)),
          true,
          now,
        ),
        AccountState.inUse,
      );
      // omp's accounts have no readings
      expect(accountState(null, true, now), AccountState.inUse);
    });

    test('the limit ends at the refusal or the full window', () {
      expect(limitEnd(full, now), now + hour);
      expect(
        limitEnd(
          const LoginUsage(at: now, blocked: now + 2 * hour, h5: 10),
          now,
        ),
        now + 2 * hour,
      );
      expect(limitEnd(const LoginUsage(at: now, h5: 100), now), isNull);
      expect(limitEnd(null, now), isNull);
    });

    test(
      'an older server: no folders or claudeInUse, a row it cannot read',
      () {
        final a = profileAccounts({
          'profiles': [
            {
              'id': 'p',
              'logins': [
                {'id': 'a', 'name': 'a@example.com'},
                {'id': 7},
              ],
            },
          ],
        }, 'p')!;
        expect(a.claude.map((l) => l.id), ['a']);
        expect(a.claudeInUse, isEmpty);
        expect(a.codex, isNull);
        expect(profileAccounts({'profiles': []}, 'p'), isNull);
        expect(profileAccounts('nonsense', 'p'), isNull);
        expect(windowLogins({'logins': []}), isNull);
        expect(ompRows(null), isEmpty);
      },
    );

    test('a refusal in words', () {
      String why(int status, String body) => refusal(
        (
          status: status,
          headers: const {},
          body: Uint8List.fromList(utf8.encode(body)),
        ),
        'en',
        WebKey.codexBusy,
      );
      expect(
        why(409, '{"where":"busy","error":""}'),
        webString(WebKey.codexBusy, 'en'),
      );
      expect(
        why(409, '{"where":"codex-keyring","error":"x"}'),
        webString(WebKey.codexKeyring, 'en'),
      );
      expect(why(503, '{"error":""}'), webString(WebKey.serverLogDetail, 'en'));
      expect(why(404, 'no such login'), 'no such login');
    });

    test('the version and build', () {
      expect(appVersion(name: '0.1.0', build: '123'), '0.1.0 (123)');
      expect(appVersion(name: '0.1.0', build: ''), '0.1.0 (dev)');
    });
  });

  group('the sheet', () {
    late Rig rig;
    setUp(() => rig = Rig());
    tearDown(() {
      if (rig.tab != null) rig.dispose();
    });

    /// Opens a window of profile Work whose agent is [provider] and taps its chip.
    Future<void> openSheet(
      WidgetTester t, {
      AgentProvider provider = AgentProvider.claude,
      bool old = false,
      bool canAdd = true,
      HttpAnswer? use,
      bool tap = true,
    }) async {
      final now = DateTime.now().millisecondsSinceEpoch;
      await rig.open(
        t,
        // the rig's chat is of the listed Claude window: the agent is the one its hello names
        win: window(4791, '/home/u/notes', profile: work),
        hello: {
          'kind': 'hello',
          'protocol': 41,
          'capabilities': Rig.caps(provider: provider.name),
        },
      );
      rig.ch.onHttp = (port, method, path) async => switch ((method, path)) {
        ('GET', '/system/profiles') => answer(
          profiles(now, old: old, canAdd: canAdd),
        ),
        ('GET', '/agent-logins') => answer(logins(now)),
        ('POST', '/system/profiles/codex/use') =>
          use ?? answer({'current': 'y'}),
        ('POST', '/agent-logins') => answer({'current': 'b'}),
        _ => answer(null, 404),
      };
      if (!tap) return;
      await t.tap(find.byKey(const ValueKey('profile-chip')));
      await t.pumpAndSettle();
    }

    testWidgets('the chip takes taps 48 dp tall', (t) async {
      await openSheet(t, tap: false);
      final chip = t.getRect(find.byKey(const ValueKey('profile-chip-target')));
      final x = chip.center.dx;
      // its look stays inside the 40 dp pill
      expect(chip.height, 40);
      Future<bool> opens(double y) async {
        await t.tapAt(Offset(x, y));
        await t.pumpAndSettle();
        final open = find.text('Accounts').evaluate().isNotEmpty;
        if (open) {
          Navigator.of(t.element(find.text('Accounts'))).pop();
          await t.pumpAndSettle();
        }
        return open;
      }

      expect(await opens(chip.center.dy - 23.9), isTrue);
      expect(await opens(chip.center.dy + 23.9), isTrue);
      expect(await opens(chip.center.dy - 24.5), isFalse);
    });

    List<Object?> posted(String path) => [
      for (final c in rig.ch.calls)
        if (c.method == 'POST' && c.path == path)
          jsonDecode(utf8.decode(c.body)),
    ];

    testWidgets('a Claude window: its login and the accounts by state', (
      t,
    ) async {
      await openSheet(t);
      expect(find.text('This window'), findsOneWidget);
      // the window's logins but a signed-out one, its own checked, with its readings
      expect(find.byKey(const ValueKey('window-login-a')), findsOneWidget);
      expect(find.byKey(const ValueKey('window-login-b')), findsOneWidget);
      expect(find.byKey(const ValueKey('window-login-c')), findsNothing);
      expect(
        find.text('Example Org · max · week 40% · 5h 12%'),
        findsOneWidget,
      );
      expect(find.text('Accounts'), findsOneWidget);
      expect(find.text('CLAUDE'), findsOneWidget);
      expect(find.text('CHATGPT'), findsOneWidget);
      // ann and x in use; bob at its limit; cat and z signed out
      expect(find.text('In use'), findsNWidgets(2));
      expect(find.textContaining('Limit until '), findsOneWidget);
      expect(find.text('Signed out'), findsNWidgets(2));
      // Use only on the ChatGPT account that is neither current nor signed out
      expect(find.widgetWithText(OutlinedButton, 'Use'), findsOneWidget);
      await t.tap(find.widgetWithText(OutlinedButton, 'Use'));
      await t.pumpAndSettle();
      expect(posted('/system/profiles/codex/use'), [
        {'id': work.id, 'login': 'y'},
      ]);
      // the window's other login
      await t.tap(find.byKey(const ValueKey('window-login-b')));
      await t.pumpAndSettle();
      expect(posted('/agent-logins'), [
        {'login': 'b'},
      ]);
    });

    testWidgets('a Codex window has no Claude row', (t) async {
      await openSheet(t, provider: AgentProvider.codex);
      expect(find.text('This window'), findsNothing);
      expect(rig.ch.requests, isNot(contains('GET /agent-logins')));
      expect(find.text('Accounts'), findsOneWidget);
    });

    testWidgets('a refused Use says why', (t) async {
      await openSheet(t, use: answer({'where': 'busy', 'error': ''}, 409));
      await t.tap(find.widgetWithText(OutlinedButton, 'Use'));
      await t.pumpAndSettle();
      expect(
        find.text(
          webString(WebKey.switchFail, 'en') +
              webString(WebKey.codexBusy, 'en'),
        ),
        findsOneWidget,
      );
    });

    testWidgets('no Use where the profile cannot switch', (t) async {
      await openSheet(t, canAdd: false);
      expect(find.widgetWithText(OutlinedButton, 'Use'), findsNothing);
    });

    testWidgets('an older server: no Claude login in use', (t) async {
      await openSheet(t, old: true);
      expect(find.text('Accounts'), findsOneWidget);
      // only the ChatGPT account the profile runs on
      expect(find.text('In use'), findsOneWidget);
    });
  });
}
