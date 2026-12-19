// The server stopped during a turn of this session (a forced restart, a stop, a crash): under the resumed line, a note
// says so, and Continue asks the agent to go on; nothing is sent by itself. Continue is gone once the user has sent
// anything after the line. The texts are the web's own (web/src/plugins/feed/DoneLine.tsx).
import 'package:flutter/material.dart';
import 'package:nb_protocol/nb_protocol.dart';

import '../comments/strings.g.dart';
import '../theme.dart';
import 'bubbles.dart';
import 'feed.dart';
import 'window_tab.dart';

class TurnCut extends StatefulWidget {
  const TurnCut(this.tab, this.item, {super.key});
  final WindowTab tab;
  final NoticeItem item;

  @override
  State<TurnCut> createState() => _TurnCutState();
}

class _TurnCutState extends State<TurnCut> {
  bool _sent = false;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    final tab = widget.tab;
    final items = tab.windowState.feed.items;
    final at = items.indexOf(widget.item);
    final offer =
        !_sent &&
        at >= 0 &&
        !items.skip(at + 1).any((i) => i is UserItem) &&
        !tab.windowState.busy &&
        tab.connection.state == TabState.open;
    return Column(
      children: [
        FeedItemView(widget.item),
        Wrap(
          alignment: WrapAlignment.center,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(
              webString(WebKey.turnCut, lang),
              style: TextStyle(color: c.accent, fontSize: 13),
            ),
            if (offer)
              TextButton(
                onPressed: () {
                  final sent = tab.connection.send(
                    ClientMessageSend(
                      id: uuidV4(),
                      text: webString(WebKey.turnCutMessage, lang),
                    ),
                  );
                  if (sent) setState(() => _sent = true);
                },
                child: Text(webString(WebKey.turnCutContinue, lang)),
              ),
          ],
        ),
      ],
    );
  }
}
