import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/sign_in.dart';
import 'package:nb_app/comments/strings.g.dart';

import 'support/fakes.dart';
import 'support/rig.dart';

void main() {
  late Rig r;
  setUp(() => r = Rig());
  tearDown(() => r.dispose());

  final tip = webString(WebKey.agentSignInTip, 'en');
  final go = webString(WebKey.agentSignInClaude, 'en');
  final send = webString(WebKey.agentSignInSend, 'en');
  final field = find.descendant(
    of: find.byType(SignInSheet),
    matching: find.byType(TextField),
  );

  testWidgets(
    'issue 771: a login that is gone: the chip, the sheet with the link and the code; signed in, both go',
    (t) async {
      await r.open(t);
      expect(find.text(tip), findsNothing);
      r.ch.onHttp = (port, method, path) async {
        final body = r.ch.calls.last.body;
        final code = body.isEmpty
            ? null
            : (jsonDecode(utf8.decode(body)) as Map)['code'];
        if (code == 'bad') {
          return answer(
            503,
            jsonEncode({
              'error': "Couldn't log in: That code wasn't accepted.",
            }),
          );
        }
        return answer(
          200,
          jsonEncode(
            code == null
                ? {'url': 'https://claude.ai/oauth/authorize?x'}
                : {'signedIn': true},
          ),
        );
      };
      r.event({'kind': 'sign-in', 'needed': true});
      await t.pumpAndSettle();
      expect(find.text(tip), findsOneWidget);

      await t.tap(find.text(go));
      await t.pumpAndSettle();
      expect(find.byType(SignInSheet), findsOneWidget);
      expect(r.ch.requests.last, 'POST /agent-account');
      expect(find.text('claude.ai ↗'), findsOneWidget);

      await t.enterText(field, 'bad');
      await t.tap(find.text(send));
      await t.pumpAndSettle();
      expect(
        find.text("Couldn't log in: That code wasn't accepted."),
        findsOneWidget,
      );

      await t.enterText(field, ' good#s ');
      await t.tap(find.text(send));
      await t.pumpAndSettle();
      expect(
        r.ch.calls
            .map((c) => utf8.decode(c.body))
            .where((b) => b.contains('code')),
        ['{"code":"bad"}', '{"code":"good#s"}'],
      );
      expect(
        find.byType(SignInSheet),
        findsOneWidget,
      ); // until the window says so
      r.event({'kind': 'sign-in', 'needed': false});
      await t.pumpAndSettle();
      expect(find.byType(SignInSheet), findsNothing);
      expect(find.text(tip), findsNothing);
    },
  );
}
