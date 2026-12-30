# widget-kit

Home screen widgets that any launcher can show. An app says what a widget has to say (`Face`), and the kit decides what fits at
each size, in light, in dark and at the reader's own text size. It uses the platform's RemoteViews and nothing else.

```java
public final class InboxWidget extends KitWidget {
    @Override protected Face face(Context c, int id) {
        return new Face().label(c.getString(R.string.w_inbox)).value("12", c.getString(R.string.w_unread))
            .asOf(WidgetKit.when(c, lastSync)).tap(WidgetKit.open(c, MainActivity.class, "inbox"));
    }
    @Override protected Face trouble(Context c) { return Widgets.trouble(c); }
}
```

## What an app does

1. Take the module (`com.asystemofcells:widget-kit`), or copy `src/main/java` and `src/main/res` into a generated project and
   add `import <your package>.R;` to `WidgetKit.java`.
2. One class per widget, one `<receiver>` with `APPWIDGET_UPDATE`, one `res/xml/*_info.xml`. Copy the attributes from
   [`docs/info-template.xml`](docs/info-template.xml).
3. Call `WidgetKit.refresh(context, InboxWidget.class)` when the data changes. There is no timer.
4. Return made-up content from `sample`, and call `offerPreviews` when the app starts: the launcher's list then shows the real widget.
5. Put its own words in its own string resources. The kit has none.

## What the kit does

- **Sizes:** fifteen layouts from one Face. The launcher swaps them itself, without waking the app (Android 12 and later).
- **One row:** one line, with the main keys at its end. Keys alone fill the widget as a grid.
- **Large text:** more height per line, so fewer lines and never cut ones. `followTextSize` redraws on a change.
- **Order when room is short:** buttons, the figure, the title, the bar, rows, then the body.
- **Presses:** read the target with `WidgetKit.opened(intent)`, which ignores a reopening from recent apps. Rows and buttons are at least 48dp. Every press is explicit and can't be altered.
- **Drawings:** `Art` is drawn for light and for dark, shared between sizes, and is never the only carrier of a fact.
- **A private home screen:** `WidgetSwitch` keeps one off-until-pressed choice per widget, such as showing titles.
- **Other processes:** `Snapshot` is a small file for apps whose data a broadcast can't reach.
- **Colour:** override `wk_accent`, `wk_accent_fill` or any other `wk_` colour by declaring the same name.

## House rules

State is a shape and a word, never only a colour. Nothing counts streaks or nags. Names of people, titles of mail and the like
stay hidden until the person shows them. Every widget can be resized down to one row.

See them all at every size with [`widget-bench`](../widget-bench/README.md).
