import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/ui/paper.dart';
import 'package:nb_app/files/diff_screen.dart';
import 'package:nb_app/files/files_pane.dart';
import 'package:nb_app/files/git.dart';
import 'package:nb_app/theme.dart';
import 'package:nb_app/ui/folder_tabs.dart';
import 'package:nb_channel/nb_channel.dart';
import 'package:nb_protocol/nb_protocol.dart';

import 'support/fakes.dart';
import 'support/rig.dart';
import 'support/sheet.dart';

/// The screen position of [word] in the rendered paragraphs inside [within].
Offset wordAt(
  WidgetTester t,
  String word, {
  required Finder within,
  int nth = 0,
}) {
  var seen = 0;
  for (final p in t.renderObjectList<RenderParagraph>(
    find.descendant(of: within, matching: find.byType(RichText)),
  )) {
    final text = p.text.toPlainText();
    final i = text.indexOf(word);
    if (i == -1 || seen++ < nth) continue;
    final box = p
        .getBoxesForSelection(
          TextSelection(baseOffset: i, extentOffset: i + word.length),
        )
        .first;
    return p.localToGlobal(box.toRect().center);
  }
  throw StateError('no $word');
}

const patch = '''diff --git a/lib/a.dart b/lib/a.dart
index 111..222 100644
--- a/lib/a.dart
+++ b/lib/a.dart
@@ -1,3 +1,4 @@
 keep one
-old line
+new line
+added line
 keep two
@@ -20,2 +21,2 @@
 tail
-gone
+here
''';

HttpAnswer json(Object? o, [int status = 200]) => answer(status, jsonEncode(o));

void main() {
  group('parsePatch', () {
    test('rows with both line numbers, hunks, counts', () {
      final p = parsePatch(patch);
      expect(p.hunks, hasLength(2));
      expect((p.add, p.del), (3, 2));
      final rows = p.hunks.first.rows;
      expect(
        [for (final r in rows) '${r.t}${r.o ?? ''}:${r.n ?? ''}:${r.s}'],
        [
          ' 1:1:keep one',
          '-2::old line',
          '+:2:new line',
          '+:3:added line',
          ' 3:4:keep two',
        ],
      );
      expect(p.hunks.last.rows.first.o, 20);
      expect(p.hunks.last.rows.first.n, 21);
    });

    test('a binary patch and an empty one', () {
      expect(parsePatch('Binary files a/x and b/x differ\n').binary, isTrue);
      expect(parsePatch('').hunks, isEmpty);
    });
  });

  group('in a window', () {
    late Rig r;
    setUp(() => r = Rig());
    tearDown(() => r.dispose());

    final changes = {
      'repo': true,
      'branch': 'feature',
      'live': true,
      'base': 'main',
      'detected': 'main',
      'how': 'reflog',
      'uncommitted': false,
      'unrelated': false,
      'mergeBase': 'b' * 40,
      'commits': <Object>[],
      'commitCount': 0,
      'candidates': ['main'],
      'files': [
        {
          'path': 'lib/a.dart',
          'status': 'M',
          'add': 3,
          'del': 2,
          'binary': false,
        },
        {
          'path': 'logo.png',
          'status': 'A',
          'add': null,
          'del': null,
          'binary': true,
        },
        {'path': 'new.txt', 'status': 'A', 'add': 0, 'del': 0, 'binary': false},
      ],
      'truncated': false,
    };
    final log = {
      'repo': true,
      'commits': [
        {
          'sha': 'a' * 40,
          'parents': <String>[],
          'author': 'Dev',
          'at': 1700000000,
          'subject': 'Add the thing',
          'refs': ['HEAD -> feature'],
        },
      ],
      'tip': 'a' * 40,
      'more': false,
    };
    final commit = {
      'sha': 'a' * 40,
      'author': 'Dev',
      'at': 1700000000,
      'message': 'Add the thing\n\nWith a body.',
      'files': [
        {
          'path': 'lib/a.dart',
          'status': 'M',
          'add': 3,
          'del': 2,
          'binary': false,
        },
      ],
      'truncated': false,
    };

    Future<void> open(
      WidgetTester t, {
      Object? gitStatus = const {
        'branch': 'feature',
        'detached': false,
        'dirty': true,
      },
      Map<String, String> patches = const {},
      double inset = 0,
      // answers first; null leaves the request to the answers below
      HttpAnswer? Function(Uri u)? also,
    }) async {
      await r.open(
        t,
        events: [
          {
            'kind': 'session',
            'id': 's',
            'root': '/home/u/notes',
            'title': 'x',
            'model': 'm',
          },
        ],
      );
      r.ch.onHttp = (port, method, path) async {
        final u = Uri.parse(path);
        if (also?.call(u) case final a?) return a;
        switch (u.path) {
          case '/git-status':
            return json(gitStatus);
          case '/vcs-diff':
            return json(changes);
          case '/vcs-file':
            return json({
              'patch': patches[u.queryParameters['path']] ?? patch,
              'truncated': false,
            });
          case '/vcs-log':
            return json(log);
          case '/vcs-commit':
            return json(commit);
          case '/vcs-commit-file':
            return json({'patch': patch, 'truncated': false});
          case '/tree':
            return json([
              {'name': 'lib', 'dir': true},
            ]);
        }
        return answer(404, 'no');
      };
      final nav = Navigator.of(t.element(find.byType(Scaffold).first));
      nav.push(
        MaterialPageRoute<void>(
          builder: (_) => Scaffold(
            body: FilesPane(tab: r.tab!, topInset: inset),
          ),
        ),
      );
      await t.pumpAndSettle();
    }

    testWidgets('outside a repository the tabs are hidden', (t) async {
      await open(t, gitStatus: null);
      expect(find.text('Changes'), findsNothing);
      expect(find.text('Log'), findsNothing);
      expect(find.text('lib'), findsOneWidget);
    });

    testWidgets('in a repository: Files, Changes and Log tabs', (t) async {
      await open(t);
      for (final label in ['Files', 'Changes', 'Log']) {
        expect(find.text(label), findsOneWidget);
      }
      await t.tap(find.text('Changes'));
      await t.pumpAndSettle();
      expect(find.text('feature'), findsOneWidget);
      expect(find.text('against main'), findsOneWidget);
      expect(find.text('a.dart'), findsOneWidget);
      expect(find.text('+3 '), findsNothing);
      await t.tap(find.text('Files'));
      await t.pumpAndSettle();
      expect(find.text('lib'), findsOneWidget);
    });

    testWidgets(
      'changes, the log and a commit lie on paper cards (issue 760)',
      (t) async {
        await open(t);
        bool on(String text) => find
            .ancestor(of: find.text(text), matching: find.byType(PaperCard))
            .evaluate()
            .isNotEmpty;
        await t.tap(find.text('Changes'));
        await t.pumpAndSettle();
        expect(on('a.dart'), isTrue);
        expect(on('new.txt'), isTrue);
        expect(on('against main'), isFalse);
        await t.tap(find.text('Log'));
        await t.pumpAndSettle();
        expect(on('Add the thing'), isTrue);
        await t.tap(find.text('Add the thing'));
        await t.pumpAndSettle();
        expect(on('a.dart'), isTrue);
      },
    );

    testWidgets(
      'Files, Changes and Log are a smaller pill, inset from the pane\'s (issue 760)',
      (t) async {
        await open(t);
        final tabs = find.byType(FolderTabs);
        expect(t.widget<FolderTabs>(tabs).pill, isTrue);
        expect(t.widget<FolderTabs>(tabs).fontSize, 13);
        expect(t.getSize(tabs).height, 32);
        expect(t.getRect(tabs).left, 16);
      },
    );

    testWidgets('a changed file opens its diff: numbers, tints, no wrap', (
      t,
    ) async {
      await open(t);
      await t.tap(find.text('Changes'));
      await t.pumpAndSettle();
      await t.tap(find.text('a.dart'));
      await t.pumpAndSettle();
      expect(find.byType(DiffScreen), findsOneWidget);
      expect(r.ch.requests.last, 'GET /vcs-file?path=lib%2Fa.dart');
      expect(find.text('old line'), findsOneWidget);
      expect(find.text('new line'), findsOneWidget);
      expect(find.text('@@ -1,3 +1,4 @@'), findsOneWidget);
      final c = Theme.of(
        t.element(find.byType(DiffScreen)),
      ).extension<NbColors>()!;
      Color? tint(String text) => t
          .widgetList<Container>(
            find.ancestor(
              of: find.text(text),
              matching: find.byType(Container),
            ),
          )
          .map((w) => w.color)
          .whereType<Color>()
          .firstOrNull;
      expect(tint('new line'), c.synAddBg);
      expect(tint('old line'), c.synDelBg);
      expect(tint('keep one'), isNull);
      // the new line number of the added row
      expect(find.text('2'), findsWidgets);
      await t.tap(find.byTooltip('Close'));
      await t.pumpAndSettle();
      expect(find.byType(DiffScreen), findsNothing);
    });

    testWidgets('a binary file and an empty one say so', (t) async {
      await open(t, patches: {'new.txt': ''});
      await t.tap(find.text('Changes'));
      await t.pumpAndSettle();
      await t.tap(find.text('logo.png'));
      await t.pumpAndSettle();
      expect(find.text('Binary file, not shown'), findsOneWidget);
      await t.tap(find.byTooltip('Close'));
      await t.pumpAndSettle();
      await t.tap(find.text('new.txt'));
      await t.pumpAndSettle();
      expect(find.text('Empty file'), findsOneWidget);
    });

    testWidgets('a failed patch says so and Retry asks again', (t) async {
      await open(t);
      await t.tap(find.text('Changes'));
      await t.pumpAndSettle();
      final old = r.ch.onHttp!;
      var up = false;
      r.ch.onHttp = (port, method, path) async {
        if (path.startsWith('/vcs-file') && !up) return json(null, 403);
        return old(port, method, path);
      };
      await t.tap(find.text('a.dart'));
      await t.pumpAndSettle();
      expect(find.text('This file is outside the project.'), findsOneWidget);
      up = true;
      await t.tap(find.text('Retry'));
      await t.pumpAndSettle();
      expect(find.text('new line'), findsOneWidget);
    });

    const repeated = '''@@ -1,3 +1,3 @@
 same
-old
+new
 same
''';

    Future<void> openDiffOf(WidgetTester t, {String file = 'a.dart'}) async {
      await t.tap(find.text('Changes'));
      await t.pumpAndSettle();
      await t.tap(find.text(file));
      await t.pumpAndSettle();
    }

    testWidgets('a comment on a repeated line anchors where it was selected', (
      t,
    ) async {
      await open(t, patches: {'lib/a.dart': repeated});
      await openDiffOf(t);
      await t.longPressAt(
        wordAt(t, 'same', within: find.byType(DiffScreen), nth: 1),
      );
      await t.pumpAndSettle();
      await t.tap(
        find.descendant(
          of: find.byType(DiffScreen),
          matching: find.byTooltip('Comment'),
        ),
      );
      await t.pumpAndSettle();
      await sendNote(t);
      await t.pumpAndSettle();
      final a = r.tab!.comments.all.single.anchor as TextAnchor;
      // `same old new same`: the second one
      expect(a.start, 13);
    });

    Map<String, Object?> note(String id, int start, {String? ref}) => {
      'id': id,
      'text': 'n $id',
      'status': 'pending',
      'createdAt': 1,
      'anchor': {
        'source': {'kind': 'file', 'path': 'lib/a.dart', 'ref': ?ref},
        'start': start,
        'end': start + 3,
        'quote': 'new',
        'prefix': 'same old ',
        'suffix': ' same',
      },
    };

    List<String> painted(WidgetTester t) {
      final out = <String>[];
      for (final p in t.renderObjectList<RenderParagraph>(
        find.descendant(
          of: find.byType(DiffScreen),
          matching: find.byType(RichText),
        ),
      )) {
        p.text.visitChildren((s) {
          if (s is TextSpan &&
              s.style?.backgroundColor != null &&
              s.text != null) {
            out.add(s.text!);
          }
          return true;
        });
      }
      return out;
    }

    testWidgets('the comments of the diff are painted; a commit\'s are not on '
        'the working diff', (t) async {
      await open(t, patches: {'lib/a.dart': repeated});
      r.event({
        'kind': 'comments',
        'items': [note('a', 9), note('b', 9, ref: 'main')],
      });
      await t.pumpAndSettle();
      await openDiffOf(t);
      expect(painted(t), ['new']);
    });

    testWidgets('a big diff builds only the rows near the screen', (t) async {
      final big = StringBuffer('@@ -1,2900 +1,2900 @@\n');
      for (var i = 0; i < 2900; i++) {
        big.writeln(' line $i');
      }
      await open(t, patches: {'lib/a.dart': big.toString()});
      await openDiffOf(t);
      expect(find.byType(DiffScreen), findsOneWidget);
      expect(find.textContaining('line ').evaluate().length, lessThan(100));
    });

    testWidgets('pages of the pane start below the room the host keeps', (
      t,
    ) async {
      await open(t, inset: 100);
      expect(
        t.getTopLeft(find.byType(FolderTabs)).dy,
        greaterThanOrEqualTo(100),
      );
      await t.tap(find.text('Log'));
      await t.pumpAndSettle();
      await t.tap(find.text('Add the thing'));
      await t.pumpAndSettle();
      expect(t.getTopLeft(find.byType(AppBar)).dy, greaterThanOrEqualTo(100));
    });

    testWidgets('a diff over 3000 rows waits for Show', (t) async {
      final big = StringBuffer('@@ -1,3100 +1,3100 @@\n');
      for (var i = 0; i < 3100; i++) {
        big.writeln(' line $i');
      }
      await open(t, patches: {'lib/a.dart': big.toString()});
      await t.tap(find.text('Changes'));
      await t.pumpAndSettle();
      await t.tap(find.text('a.dart'));
      await t.pumpAndSettle();
      expect(find.text('Large diff: 3100 lines.'), findsOneWidget);
      expect(find.text('line 5'), findsNothing);
    });

    testWidgets(
      'the log lists commits; a commit opens its files and a file its diff',
      (t) async {
        await open(t);
        await t.tap(find.text('Log'));
        await t.pumpAndSettle();
        expect(find.text('Add the thing'), findsOneWidget);
        await t.tap(find.text('Add the thing'));
        await t.pumpAndSettle();
        expect(find.textContaining('With a body.'), findsOneWidget);
        await t.tap(find.text('a.dart'));
        await t.pumpAndSettle();
        expect(find.byType(DiffScreen), findsOneWidget);
        expect(
          r.ch.requests.last,
          contains('/vcs-commit-file?sha=${'a' * 40}'),
        );
        // back from the diff and from the commit returns to the log
        await t.tap(find.byTooltip('Close'));
        await t.pumpAndSettle();
        await t.tap(find.byType(BackButton));
        await t.pumpAndSettle();
        expect(find.text('Add the thing'), findsOneWidget);
      },
    );

    testWidgets(
      'a comment on a selection in a diff is anchored as the desktop does',
      (t) async {
        await open(t);
        await t.tap(find.text('Changes'));
        await t.pumpAndSettle();
        await t.tap(find.text('a.dart'));
        await t.pumpAndSettle();
        await t.longPressAt(
          wordAt(t, 'added', within: find.byType(DiffScreen)),
        );
        await t.pumpAndSettle();
        await t.tap(
          find.descendant(
            of: find.byType(DiffScreen),
            matching: find.byTooltip('Comment'),
          ),
        );
        await t.pumpAndSettle();
        await sendNote(t);
        await t.pumpAndSettle();
        final a = r.tab!.comments.all.single.anchor as TextAnchor;
        final s = a.source as AnchorSourceFile;
        expect((s.path, s.ref), ('lib/a.dart', null));
        // the text of the code rows, each row's text then a space
        const text =
            'keep one old line new line added line keep two tail gone here';
        expect(a.quote, 'added');
        expect(a.start, text.indexOf('added'));
        expect(a.prefix, text.substring(0, a.start.toInt()));
      },
    );

    testWidgets('a comment on a commit\'s diff carries the short hash', (
      t,
    ) async {
      await open(t);
      await t.tap(find.text('Log'));
      await t.pumpAndSettle();
      await t.tap(find.text('Add the thing'));
      await t.pumpAndSettle();
      await t.tap(find.text('a.dart'));
      await t.pumpAndSettle();
      await t.longPressAt(wordAt(t, 'gone', within: find.byType(DiffScreen)));
      await t.pumpAndSettle();
      await t.tap(
        find.descendant(
          of: find.byType(DiffScreen),
          matching: find.byTooltip('Comment'),
        ),
      );
      await t.pumpAndSettle();
      await sendNote(t);
      await t.pumpAndSettle();
      final s =
          (r.tab!.comments.all.single.anchor as TextAnchor).source
              as AnchorSourceFile;
      expect(s.ref, 'a' * 7);
    });

    group('the branch and what it is compared with', () {
      Map<String, Object?> source(String kind, String ref) => {
        'id': kind == 'checkout' ? 'here' : 'ref:$ref',
        'kind': kind,
        'label': ref,
        'ref': ref,
      };
      late List<Map<String, Object?>> sources;
      late String here;
      HttpAnswer Function()? refuse;

      /// A host with this folder on `feature`, a worktree on `fix/one` and a branch `main`; each list of changes names
      /// its source and base in its one file.
      Future<void> host(WidgetTester t) async {
        here = 'feature';
        refuse = null;
        sources = [
          source('checkout', 'feature'),
          source('worktree', 'fix/one'),
          source('branch', 'main'),
        ];
        HttpAnswer? answers(Uri u) {
          final q = u.queryParameters;
          switch (u.path) {
            case '/sources':
              return json([source('checkout', here), ...sources.skip(1)]);
            case '/vcs-branches':
              return json([
                for (final s in sources)
                  {
                    'id': s['id'],
                    'branch': s['ref'],
                    'base': s['ref'] == 'main' ? null : 'main',
                    'ahead': 3,
                    'dirty': s['ref'] == 'fix/one',
                    'busy': false,
                    'at': 1,
                  },
              ]);
            case '/git-switch':
              if (refuse case final no?) return no();
              final body = jsonDecode(utf8.decode(r.ch.calls.last.body)) as Map;
              here = body['branch'] as String;
              return json({'branch': here});
            case '/vcs-diff':
              final src = q['src'], base = q['base'];
              final whole = base == null
                  ? null
                  : base == 'BASE'
                  ? 'main'
                  : base;
              return json({
                ...changes,
                'branch': src?.substring(4) ?? here,
                'live': src != 'ref:main',
                'uncommitted': whole == null,
                'base': whole,
                'candidates': ['main', 'release'],
                'files': [
                  {
                    ...(changes['files'] as List).first as Map,
                    'path': '${src ?? 'here'}-${base ?? 'none'}.dart'
                        .replaceAll(RegExp('[:/]'), '_'),
                  },
                ],
              });
          }
          return null;
        }

        await open(t, also: answers);
        await t.tap(find.text('Changes'));
        await t.pumpAndSettle();
      }

      /// A sheet comes or goes; a spinner under it never settles.
      Future<void> sheetMoves(WidgetTester t) async {
        for (var i = 0; i < 10; i++) {
          await t.pump(const Duration(milliseconds: 50));
        }
      }

      Future<void> pick(WidgetTester t, String what, String key) async {
        await t.tap(find.byKey(ValueKey(what)));
        await t.pumpAndSettle();
        await t.tap(find.byKey(ValueKey(key)));
        await t.pumpAndSettle();
      }

      testWidgets('the whole branch against main, remembered', (t) async {
        await host(t);
        expect(find.text('here-none.dart'), findsOneWidget);
        expect(find.text('Uncommitted'), findsOneWidget);
        await pick(t, 'pick-base', 'compare-BASE');
        expect(find.text('here-BASE.dart'), findsOneWidget);
        expect(find.text('against main'), findsOneWidget);
        expect(r.tab!.stores.wholeBranch.on, isTrue);
        // the file's patch is asked for with the same base
        await t.tap(find.text('here-BASE.dart'));
        await t.pumpAndSettle();
        expect(Uri.parse(r.ch.requests.last.substring(4)).queryParameters, {
          'path': 'here-BASE.dart',
          'base': 'BASE',
        });
        await t.tap(find.byTooltip('Close'));
        await t.pumpAndSettle();
        // a branch by name is for now only
        await pick(t, 'pick-base', 'compare-release');
        expect(find.text('here-release.dart'), findsOneWidget);
        expect(r.tab!.stores.wholeBranch.on, isTrue);
        await pick(t, 'pick-base', 'compare-');
        expect(find.text('here-none.dart'), findsOneWidget);
        expect(r.tab!.stores.wholeBranch.on, isFalse);
      });

      testWidgets('a worktree\'s changes, its marks and its comments\' ref', (
        t,
      ) async {
        await host(t);
        await t.tap(find.byKey(const ValueKey('pick-branch')));
        await t.pumpAndSettle();
        expect(find.text('↑3 · Has changes'), findsOneWidget);
        // git keeps a worktree's branch there: only a plain branch can be switched to
        expect(find.text('Switch'), findsOneWidget);
        await t.tap(find.text('fix/one'));
        await t.pumpAndSettle();
        expect(find.text('ref_fix_one-none.dart'), findsOneWidget);
        expect(find.text('fix/one'), findsOneWidget);
        await t.tap(find.text('ref_fix_one-none.dart'));
        await t.pumpAndSettle();
        expect(t.widget<DiffScreen>(find.byType(DiffScreen)).ref, 'fix/one');
        expect(r.ch.requests.last, contains('src=ref%3Afix%2Fone'));
        expect(r.ch.requests, isNot(contains('POST /git-switch')));
      });

      testWidgets(
        'a slow answer for the last pick never shows under this one',
        (t) async {
          await host(t);
          final old = r.ch.onHttp!;
          final slow = Completer<void>();
          r.ch.onHttp = (port, method, path) async {
            final a = await old(port, method, path);
            if (path.contains('src=ref%3Amain')) await slow.future;
            return a;
          };
          await t.tap(find.byKey(const ValueKey('pick-branch')));
          await t.pumpAndSettle();
          await t.tap(find.byKey(const ValueKey('source-ref:main')));
          await sheetMoves(t);
          expect(find.text('here-none.dart'), findsNothing);
          await t.tap(find.byKey(const ValueKey('pick-branch')));
          await sheetMoves(t);
          await t.tap(find.byKey(const ValueKey('source-here')));
          await t.pumpAndSettle();
          slow.complete();
          await t.pumpAndSettle();
          expect(find.text('here-none.dart'), findsOneWidget);
        },
      );

      testWidgets(
        'a source gone meanwhile is said, and another can be picked',
        (t) async {
          await host(t);
          final old = r.ch.onHttp!;
          // what the host answers for a source it does not know
          r.ch.onHttp = (port, method, path) async => path.contains('src=')
              ? answer(400, 'unknown source')
              : old(port, method, path);
          await pick(t, 'pick-branch', 'source-ref:main');
          expect(find.text('This branch is no longer there.'), findsOneWidget);
          await pick(t, 'pick-branch', 'source-here');
          expect(find.text('here-none.dart'), findsOneWidget);
        },
      );

      testWidgets('Switch asks, moves the folder and reads the files anew', (
        t,
      ) async {
        await host(t);
        await t.tap(find.byKey(const ValueKey('pick-branch')));
        await t.pumpAndSettle();
        await t.tap(find.text('Switch'));
        await t.pumpAndSettle();
        expect(find.text('Switch this folder to main?'), findsOneWidget);
        expect(r.ch.requests, isNot(contains('POST /git-switch')));
        await t.tap(find.byTooltip('Cancel'));
        await t.pumpAndSettle();
        expect(find.text('Switch this folder to main?'), findsNothing);
        await t.tap(find.text('Switch'));
        await t.pumpAndSettle();
        r.ch.requests.clear();
        await t.tap(find.widgetWithText(FilledButton, 'Switch'));
        await t.pumpAndSettle();
        expect(r.ch.requests, contains('POST /git-switch'));
        expect(r.ch.requests, contains('GET /vcs-diff'));
        expect(r.ch.requests, contains('GET /tree?path='));
        expect(r.ch.requests, contains('GET /vcs-log?all=1'));
        expect(find.text('main'), findsOneWidget);
        expect(find.byType(BottomSheet), findsNothing);
      });

      testWidgets('git\'s refusal is said and the sheet stays', (t) async {
        await host(t);
        refuse = () => json({
          'error': 'git',
          'detail': 'error: local changes would be overwritten:\n\ta.dart',
        }, 409);
        await t.tap(find.byKey(const ValueKey('pick-branch')));
        await t.pumpAndSettle();
        await t.tap(find.text('Switch'));
        await t.pumpAndSettle();
        await t.tap(find.widgetWithText(FilledButton, 'Switch'));
        await t.pumpAndSettle();
        expect(find.text('Git refused to switch:'), findsOneWidget);
        expect(find.textContaining('would be overwritten'), findsOneWidget);
        refuse = () => json({'error': 'busy'}, 409);
        await t.tap(find.widgetWithText(FilledButton, 'Switch'));
        await t.pumpAndSettle();
        expect(find.textContaining('An agent is at work'), findsOneWidget);
        refuse = () => throw StateError('offline');
        await t.tap(find.widgetWithText(FilledButton, 'Switch'));
        await t.pumpAndSettle();
        expect(find.text('Could not switch the branch.'), findsOneWidget);
      });

      testWidgets('many branches: a search, long names and large text fit', (
        t,
      ) async {
        t.platformDispatcher.textScaleFactorTestValue = 1.5;
        addTearDown(t.platformDispatcher.clearTextScaleFactorTestValue);
        await host(t);
        sources = [
          ...sources,
          for (var i = 0; i < 30; i++)
            source('branch', 'gh-$i-a-rather-long-branch-name-of-a-task'),
        ];
        await t.tap(find.byKey(const ValueKey('pick-branch')));
        await t.pumpAndSettle();
        await t.enterText(find.byType(TextField).last, 'GH-29');
        await t.pumpAndSettle();
        expect(find.textContaining('gh-29-'), findsOneWidget);
        expect(find.textContaining('gh-28-'), findsNothing);
        await t.tap(find.text('Switch'));
        await t.pumpAndSettle();
        expect(find.widgetWithText(FilledButton, 'Switch'), findsOneWidget);
        expect(t.takeException(), isNull);
      });
    });
  });
}
