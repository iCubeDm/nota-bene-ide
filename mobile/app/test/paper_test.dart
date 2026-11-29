import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/theme.dart';
import 'package:nb_app/ui/paper.dart';

void main() {
  testWidgets('the paper is the pane colour with its lines across and down', (
    tester,
  ) async {
    final c = NbTheme.darcula.colors;
    await tester.pumpWidget(
      MaterialApp(
        theme: NbTheme.darcula.data,
        home: const Center(
          child: SizedBox(
            width: 40,
            height: 20,
            child: Paper(child: SizedBox()),
          ),
        ),
      ),
    );
    final (ten, cm) = c.paper.first;
    expect(
      find
          .descendant(
            of: find.byType(Paper),
            matching: find.byType(CustomPaint),
          )
          .first,
      paints
        ..rect(rect: const Rect.fromLTWH(0, 0, 40, 20), color: c.paneBg)
        ..rect(rect: const Rect.fromLTWH(0, 0, 40, 1), color: ten)
        ..rect(rect: const Rect.fromLTWH(0, 0, 1, 20), color: ten)
        ..rect(rect: Rect.fromLTWH(cm, 0, 1, 20), color: ten),
    );
  });
}
