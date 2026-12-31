import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/home.dart';
import 'package:nb_app/hosts/host_link.dart';
import 'package:nb_app/main.dart';
import 'package:nb_app/notify/visible.dart';
import 'package:nb_app/settings_screen.dart';
import 'package:nb_app/store/folds.dart';
import 'package:nb_app/store/hosts.dart';
import 'package:nb_app/store/project_icons.dart';
import 'package:nb_app/store/theme_choice.dart';
import 'package:nb_app/store/unread.dart';
import 'package:nb_app/store/vault.dart';
import 'package:nb_app/update/updates.dart';
import 'package:nb_channel/nb_channel.dart';

import 'support/fakes.dart';
import 'support/updates.dart';

void main() {
  late FakeReleases gh;
  late FakeUpdatePlatform android;
  late Updates updates;
  late Directory dir;
  setUp(() async {
    dir = Directory.systemTemp.createTempSync('nb-row-');
    gh = FakeReleases();
    android = FakeUpdatePlatform(dir.path);
  });
  tearDown(() {
    updates.dispose();
    dir.deleteSync(recursive: true);
  });

  Updates make() => updates = Updates(
    build: 870,
    visible: AppVisible.test(),
    releases: gh,
    platform: android,
  );

  /// Files are read outside the test's clock, a step of the update at a time.
  Future<void> until(WidgetTester t, Finder f) async {
    for (var i = 0; i < 100 && f.evaluate().isEmpty; i++) {
      await t.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 5)),
      );
      await t.pump();
    }
    expect(f, findsOneWidget);
  }

  testWidgets('over the list: the newer build, its download, then again', (
    t,
  ) async {
    gh
      ..release = releaseOf(872)
      ..half = Completer();
    final v = MemoryVault();
    final hosts = await Hosts.load(v);
    await hosts.add(
      PairedHost(
        id: b64u(List.filled(32, 1)),
        relay: Uri.parse('wss://r.example'),
        label: 'laptop',
        pairedAt: DateTime(2026),
      ),
    );
    final f = FakeFactory()
      ..results.add(FakeChannel([window(4791, '/home/u/notes')]));
    final links = Links(hosts, f.factory, await Identity.load(v));
    await t.pumpWidget(
      NbApp(
        home: Home(
          hosts: hosts,
          unread: Unread(),
          icons: ProjectIcons(),
          folds: await Folds.load(v),
          links: links,
          onPair: () {},
          updates: make(),
          chat: (_, _) => const SizedBox(),
        ),
      ),
    );
    await t.pumpAndSettle();
    expect(find.text('Newer version 872'), findsOneWidget);
    expect(
      t.getTopLeft(find.text('Newer version 872')).dy,
      lessThan(t.getTopLeft(find.text('laptop')).dy),
    );
    await t.tap(find.text('Update'));
    await until(
      t,
      find.byWidgetPredicate(
        (w) => w is LinearProgressIndicator && w.value == 0.5,
      ),
    );
    expect(find.text('Updating to 872…'), findsOneWidget);
    expect(t.widget<FilledButton>(find.byType(FilledButton)).onPressed, isNull);
    gh.half!.complete();
    await until(t, find.text('872 is ready'));
    expect(android.installs, hasLength(1));
    links.dispose();
  });

  testWidgets('Settings: a tap looks for one; found, it offers it', (t) async {
    final v = MemoryVault();
    await t.pumpWidget(
      NbApp(
        home: SettingsScreen(
          identity: await Identity.load(v),
          hosts: await Hosts.load(v),
          themes: await ThemeChoice.load(v),
          onPair: () {},
          updates: make(),
        ),
      ),
    );
    await t.pumpAndSettle();
    final check = find.text('Check for updates');
    await t.scrollUntilVisible(
      check,
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await t.pumpAndSettle();
    await t.tap(check);
    await t.pumpAndSettle();
    expect(find.text('Up to date'), findsOneWidget);
    gh.fails = true;
    await t.tap(check);
    await t.pumpAndSettle();
    expect(find.text('Check failed'), findsOneWidget);
    gh
      ..fails = false
      ..release = releaseOf(872);
    await t.tap(check);
    await t.pumpAndSettle();
    expect(find.text('Newer version 872'), findsOneWidget);
    expect(check, findsNothing);
  });
}
