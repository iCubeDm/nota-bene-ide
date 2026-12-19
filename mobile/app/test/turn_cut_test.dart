import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/comments/strings.g.dart';

import 'support/rig.dart';

void main() {
  late Rig r;
  setUp(() => r = Rig());
  tearDown(() => r.dispose());

  final cut = webString(WebKey.turnCut, 'en');
  final go = webString(WebKey.turnCutContinue, 'en');
  final message = webString(WebKey.turnCutMessage, 'en');
  const resumed = {'kind': 'resumed', 'id': 'abcdefghij', 'cut': true};

  testWidgets(
    'a resume after a stop that cut a turn says so with Continue, which sends a short continue message once',
    (t) async {
      await r.open(t, events: [resumed]);
      expect(find.text(cut), findsOneWidget);
      await t.tapText(go);
      expect(r.sent.where((m) => m['type'] == 'send').map((m) => m['text']), [
        message,
      ]);
      expect(find.text(go), findsNothing);
      expect(find.text(cut), findsOneWidget);
    },
  );

  testWidgets(
    'once the user has sent something after it, the note stays and Continue goes',
    (t) async {
      await r.open(
        t,
        events: [
          resumed,
          {'kind': 'user', 'id': 'u1', 'text': 'go on', 'ts': 1},
        ],
      );
      expect(find.text(cut), findsOneWidget);
      expect(find.text(go), findsNothing);
    },
  );

  testWidgets('a resume with no cut has neither', (t) async {
    await r.open(
      t,
      events: [
        {'kind': 'resumed', 'id': 'abcdefghij'},
      ],
    );
    expect(find.text(cut), findsNothing);
    expect(find.text(go), findsNothing);
  });
}
