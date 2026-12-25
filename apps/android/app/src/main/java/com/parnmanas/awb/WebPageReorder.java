package com.parnmanas.awb;

import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.ScrollView;

/** Only the grip captures touch. The rest of each row keeps its normal scroll, tap and long press. */
final class WebPageReorder implements View.OnTouchListener, Runnable {
  private final ScrollView panel;
  private final LinearLayout rows;
  private final Runnable onMoved;
  private final int slop;
  private final float density;
  private View dragged;
  private int source, target, panelTop, rowsTop, scrollStep;
  private float startY, fingerY, grabOffset;
  private boolean dragging;

  WebPageReorder(ScrollView panel, LinearLayout rows, Runnable onMoved) {
    this.panel = panel;
    this.rows = rows;
    this.onMoved = onMoved;
    slop = ViewConfiguration.get(rows.getContext()).getScaledTouchSlop();
    density = rows.getResources().getDisplayMetrics().density;
  }

  void bind(View row, WebPage page) {
    View grip = row.findViewById(R.id.page_drag);
    grip.setVisibility(View.VISIBLE);
    grip.setContentDescription(rows.getContext().getString(R.string.page_reorder) + ": " + page.label());
    grip.setTag(page);
    grip.setOnTouchListener(this);
    // Also usable with a keyboard, TalkBack or a tap.
    grip.setOnClickListener(v -> {
      int index = rows.indexOfChild(row);
      PopupMenu menu = new PopupMenu(v.getContext(), v);
      if (index > 0) menu.getMenu().add(R.string.page_move_up)
          .setOnMenuItemClickListener(item -> move(row, page, index - 1));
      if (index + 1 < rows.getChildCount()) menu.getMenu().add(R.string.page_move_down)
          .setOnMenuItemClickListener(item -> move(row, page, index + 1));
      menu.show();
    });
  }

  private boolean move(View row, WebPage page, int position) {
    if (!WebPages.move(rows.getContext(), page.id, position)) return false;
    rows.removeView(row);
    rows.addView(row, position);
    onMoved.run();
    return true;
  }

  @Override public boolean onTouch(View grip, MotionEvent event) {
    int action = event.getActionMasked();
    if (action == MotionEvent.ACTION_DOWN) {
      if (dragged != null) return false;
      dragged = (View) grip.getParent();
      source = target = rows.indexOfChild(dragged);
      int[] location = new int[2];
      panel.getLocationOnScreen(location);
      panelTop = location[1];
      rows.getLocationOnScreen(location);
      rowsTop = location[1] - panelTop + panel.getScrollY();
      startY = event.getRawY() - panelTop;
      grabOffset = event.getRawY() - location[1] - dragged.getTop();
      rows.requestDisallowInterceptTouchEvent(true);
      return true;
    }
    if (dragged == null || dragged != grip.getParent()) return false;
    if (action == MotionEvent.ACTION_MOVE || action == MotionEvent.ACTION_UP) {
      fingerY = event.getRawY() - panelTop;
      if (!dragging && Math.abs(fingerY - startY) > slop) {
        dragging = true;
        dragged.setTranslationZ(8 * density);
      }
      if (dragging) {
        panel.removeCallbacks(this);
        preview();
      }
    }
    if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL
        || action == MotionEvent.ACTION_POINTER_DOWN) {
      View row = dragged;
      boolean wasDragging = dragging;
      panel.removeCallbacks(this);
      rows.requestDisallowInterceptTouchEvent(false);
      dragged = null;
      dragging = false;
      row.setTranslationZ(0);
      for (int i = 0; i < rows.getChildCount(); i++) rows.getChildAt(i).setTranslationY(0);
      if (action == MotionEvent.ACTION_UP) {
        if (!wasDragging) grip.performClick();
        else if (target != source) move(row, (WebPage) grip.getTag(), target);
      }
    }
    return true;
  }

  @Override public void run() {
    if (!dragging || !rows.isShown()) return;
    panel.scrollBy(0, scrollStep);
    preview();
  }

  private void preview() {
    // Keep the whole row visible while the finger scrolls past either edge.
    int height = dragged.getHeight() + ((LinearLayout.LayoutParams) dragged.getLayoutParams()).bottomMargin;
    int limit = rows.getHeight() - height;
    float visibleY = Math.max(0, Math.min(fingerY - grabOffset, panel.getHeight() - dragged.getHeight()));
    float top = Math.max(0, Math.min(visibleY + panel.getScrollY() - rowsTop, limit));
    dragged.setY(top);

    float edge = Math.min(56 * density, panel.getHeight() / 4f);
    float distance = fingerY < edge ? fingerY - edge : Math.max(0, fingerY - (panel.getHeight() - edge));
    scrollStep = Math.round(Math.max(-8 * density, Math.min(8 * density, distance / 6)));
    boolean moreRows = (scrollStep < 0 && top > 0) || (scrollStep > 0 && top < limit);
    if (moreRows && panel.canScrollVertically(scrollStep)) panel.postOnAnimation(this);

    // Preview the insertion without detaching the view that owns the touch stream.
    target = source;
    for (int i = 0; i < rows.getChildCount(); i++) {
      View other = rows.getChildAt(i);
      if (other == dragged) continue;
      float middle = other.getTop() + other.getHeight() / 2f;
      if (i < source && top < middle) {
        target = Math.min(target, i);
        other.setTranslationY(height);
      } else if (i > source && top + dragged.getHeight() > middle) {
        target = i;
        other.setTranslationY(-height);
      } else {
        other.setTranslationY(0);
      }
    }
  }
}
