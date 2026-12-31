// A newer build of the app, over the list of chats and in Settings: what it is, its download, and Update.
import 'package:flutter/material.dart';

import '../comments/strings.g.dart';
import '../theme.dart';
import 'updates.dart';

/// Nothing while no newer build is known.
class UpdateRow extends StatelessWidget {
  const UpdateRow({super.key, required this.updates, this.wrap});
  final Updates updates;

  /// What holds the row while there is one.
  final Widget Function(Widget row)? wrap;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: updates,
    builder: (context, _) {
      final newer = updates.newer;
      if (newer == null) return const SizedBox.shrink();
      final c = Theme.of(context).extension<NbColors>()!;
      final lang = Localizations.localeOf(context).languageCode;
      final loading = updates.step == UpdateStep.downloading;
      final failed = updates.step == UpdateStep.failed;
      String of(BatchKey k) => batchTemplate(k, lang, ['$newer']);
      final row = Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 12, 8),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    failed
                        ? webString(WebKey.updateFailed, lang)
                        : of(switch (updates.step) {
                            UpdateStep.downloading => BatchKey.updateInstalling,
                            UpdateStep.ready => BatchKey.updateReady,
                            _ => BatchKey.aboutNewer,
                          }),
                    style: TextStyle(
                      fontSize: 15,
                      color: failed ? c.destructive : c.foreground,
                    ),
                  ),
                  if (loading) ...[
                    const SizedBox(height: 8),
                    LinearProgressIndicator(value: updates.progress),
                  ],
                ],
              ),
            ),
            const SizedBox(width: 12),
            FilledButton(
              onPressed: loading ? null : updates.update,
              child: Text(webString(WebKey.updateNow, lang)),
            ),
          ],
        ),
      );
      return wrap?.call(row) ?? row;
    },
  );
}
