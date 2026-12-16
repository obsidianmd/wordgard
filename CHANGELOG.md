## 0.8.0 (2026-12-16)

### Breaking changes

`pasteHandler` is passed a `ClipboardEvent` instead of an `InputEvent` (again).

`GardSelection.replacementRange` no longer exists. Replacement should use the selection's ranges.

Cell selections now store the extent of their head cell as their base range, rather than the range between their head and anchor cells.

`CellSelection.between` has been replaced with `CellSelection.create`, which takes the positions before the head/anchor cells, rather than the positions around them.

`GardSelection.near` no longer takes a `goalColumn` argument. Instead its fourth argument now gives the default search direction.

The `refresh` option to `decoratePlots` no longer supports returning a predicate.

`Mark.Spec.keepOnSplit` now defaults to true.

`ChangeSet.Change` and `ChangeSet.Spec` have been changed to be less implicit about how changes are combined. Fitted changes are now treated differently from precise changes, and merging different specs now needs to be made explicit by wrapping them in `{merge: [...]}`.

`Correction.check` now takes both the old and the new document as arguments.

`GardState.wordAt` now returns a `{from, to}` range rather than a selection object.

### Bug fixes

Don't get stuck in composing state when the browser fails to fire a compositionend event.

Fix failure to call paste handlers with a custom selection active on Chrome.

Fix a regression in mapping range sets with adjacent replaced ranges.

Fix a bug that caused `disconnect` to be called inappropriately on widgets in a node's inner structure whenever that node was changed.

Fix an issue in the way commands like `mergeCells` determined whether any of the selected cells stuck out of the selected rectangle.

Make sure menubar drop-downs cover editor tooltips.

Fix an issue where point shape/attribute decorations would not be applied if the update starts right at that point.

Fix a bug where a point set could still be mutated by a `modify` call that reused some of its chunks.

Fix an issue where focusing the editor via the DOM sometimes reset its selection to the start of the document.

Don't blindly move selection to the editor after menu interactions that take focus.

Typing over, or inserting something like a table or line break, when a multi-range selection is active now deletes the content in the non-empty secondary ranges.

Fix tooltips and the cursor to show up in the proper place when the editor is scaled.

Typing in front of an extending character will now move the cursor past that character, rather than back before the inserted text.

Add support for nested matching plots in `decoratePlots`.

Allow `moveVertically` to create cursors between whitespace-preserving textblocks.

Fix an issue where cursor style affected by decorations would 'stick' when moving to a similar but undecorated empty block.

Fix a bug in the cell selection transaction extender that would make it create incorrect or even invalid selections when the transaction that triggered it also made document changes.

Fix a regression that left in-editor widgets editable when they shouldn't be.

Fix a bug in `RangeSet.compareRanges` that could cause it to ignore ranges right after a chunk that both sets share.

Fix broken handling of `PointSet` chunks, leading to incorrect iteration and set building in some circumstances.

Fix an issue where `ChangeSet.transform` could fail to create converging changes when manipulating set-valued marks in overlapping changes.

Make selections convering empty tables visible.

Automatically close isolating plots when parsing clipboard input.

Make sure the content element is at least as big as the scroller, so that clicking inside of that lands on the content.

Don't treat lifting a block out from the start of its parent a split of the parent.

Make `deleteEmptyPlot` avoid trying to delete a block that is needed to fulfill schema constraints.

Properly bind `moveByWord` to Alt-ArrowLeft/Right on MacOS, rather than using Cmd.

Make it harder to accidentally break up a parent node with a fitted change.

Fix an issue where child list corrections weren't notified of joined child nodes, and in some cases wouldn't run when there were content corrections active.

Fix an issue in parsing links that could add browser-dependent noise to the link in some situations.

Fix a bug that caused the `html` and `text` argument to `pasteHandler` to be flipped.

Strip body/html/head tags (and their surrounding whitespace) from pasted HTML before parsing it.

Properly make `markAllowed` return false for non-spanning marks on text nodes.

Avoid recreating a CSP policy on every paste.

Fix a crash when pasting with a CSP active that didn't allow duplicat policy names.

Make sure composing mark removal with overwriting of the mark actually removes it.

Fix a crash in table shape corrections when a cell is entirely covered by others.

Fix a crash when there were decorations inside an atomic plot.

Avoid a crash in cell selection drawing by making sure the selection ranges are sorted.

Fix a problem where `mergeCells` would drop content of cells starting with an empty plot.

Fix an issue where plugins added to an existing editor wouldn't have their `connect` method called.

Make sure table manipulation commands respect `readOnly`.

Make sure pastes in a read-only editor have no effect.

Fix a bug causing `posAtCoords` between nodes in a vertically-laid-out parent to always return a side of 1.

Fix a crash in `transformUpdate` when applying corrections.

Don't preverse marks from the block before when joining backward onto an empty block.

Fix a bug where `ChangeSet.empty` would return true for a change that changed a mark across the whole document.

Make typing over content preserve the marks of the original content.

Avoid a crash caused by trying to preserve the composition when its context has been replaced by other content.

Make sure the selection is a cursor in an inline context when composition starts.

Fix a mistake in `RangeSet.modify` that would make it recurse endlessly when called on a set with overlapping ranges.

Fix a bug in `TextblockMap.toIndex` that would cause it to return incorrect indices for positions between atom leaf nodes.

Make sure `transposeChars` keeps the marks on the character it moves.

Make sure input rules with a string `apply` option preserve the marks of the original text.

Make `InputRule.textblockType` preserve marks when it can.

Avoid hiding the cursor when the editor doesn't have focus, so that nested fields don't lose their cursor.

Fix a crash in cursor-drawing that occurs when the document contains hidden content.

Fix a bug in `moveByUnit` causing it to refuse to select nodes when in an isolating parent node.

Fix an issue that could cause an infinite loop when querying `posAtCoords` on text content that takes up no space on the screen.

Fix an issue where cursor barriers were ignored when moving out of a block with `moveVertically`.

Fix an issue in table cell pasting where splitting cells with a row span could corrupt the table.

Fix an issue where table corrections failed to properly fix cells that overlapped with others in multiple rows.

Make sure `GardSelection.skipWord` properly uses a segmenter to determine word extent.

Fix an issue where attributes with the empty string as value were treated as not present when matching attributes in the DOM parser.

Fix some issues with table correction in cases where rows below the first add width.

Fix a bug in `TableMap.cellAt` that caused it to return a bogus number instead of null when a cell is missing.

Fix broken handling of scrolling things below panels into view.

### New features

There's now also a `createOnAsterisk` input rule included in the `bulletList` schema extension.

`GardSelection` now has a `replaceWith` method that helps create a change set for a selection replacement.

`parse.Options.isOpen` now gets passed the current plot tag.

`Pos.Node` and `Pos.Plot` now support `tag`, `type`, and `content` shorthands to get at properties of their target node.

`Pos.Node` now has `posBefore` and `posAfter` getter to get position objects near the node.

`Pos.Plot` now has `posAtStart` and `posAtEnd` getter producing positions at the start/end of the plot.

`Wordgard.paste` now takes a `plain` argument to control whether to prefer plain-text paste is preferred, rather than looking at the state of the shift key.

`GardState.parseRule` now allows you to configure the set of parse rules used by the editor (available under `GardState.parseRules`).

Menu item objects now have a `configure` method to create a similar item with some of the options overwritten.

The newly exported `createTextblock` command helper function makes sure there is a textblock around the selection.

The new `GardState.groupAt` function finds the word or group of space or non-word/non-space characters at a given position.

## 0.7.0 (2026-11-11)

### Breaking changes

`Node.Group.define` now takes a spec object (including an optional debug name) rather than just a parent group.

The `event` argument passed to `pasteHandler`s may now be null.

`GardState.wordAt` can now return null when there is no word at the given position.

### Bug fixes

Fix a crash in `decoratePlots` that occurred when multiple separate changes affected a decorated plot in a single transaction.

Fix an issue where structure added at the side of a node but outside of its content element would be moved into the content element when the node's content was changed.

Don't crash if a content update changes that atomicity of a partially-replaced plot.

Fix an issue where pasting or dropping content could change the depth of the content after the change.

Make sure `insertText` doesn't create empty text nodes.

Fix an issue in `Wordgard.label` that caused it to apply the label to the wrapper, not the editable element.

Improve the performance of `ChangeSet.create` when given a long sequence of changes in inverse (end-to-start of document) order.

Make Delete/Backspace in an empty plot delete the plot before it tries to delete the leaf before or after it.

`deleteUnit`, when at the start of a wrapped textblock with direction `"backward"`, will now first try to unwrap the textblock, before joining it to a previous one.

`liftEmptyBlock` (and thus Enter when in an empty block) will now rejoin a split list item if the block is right after the split.

Fix an issue where `Decoration.Point.shape` would drop the wrappers or attributes added by marks.

Fix a bug that caused DOM updates to consider attribute sets equal that aren't.

Fix an issue that caused widgets in the middle of a spanning node to be drawn after it.

Fix an issue where updates that started or ended inside atomic nodes could emit spurious widgets.

Fix a bug with partially updated atom nodes corrupting the view tile tree.

Fix invalid syntax in dist/index.js output.

Fix an issue in `RangeSet.map` where it would duplicate ranges with changes in their middle.

Fix an issue where pasting over a custom selection could incorrectly identify the paste as not targeting the selection.

Fix `Pos.parentAt` to not always throw when .

Fix an issue where reconfiguring the event handlers only took effect when the plugin config also changed.

Fix an issue where the `openSingleQuote`/`openDoubleQuote` input rules would delete the character before the quote.

Fix a bug that prevented set-valued marks from being properly removed by change sets.

Fix an issue where double clicking between textblocks could create a block cursor there.

Fix broken handling over boundary-overlapping changes in `ChangeSet.clip`.

Fix a bug in range and point sets where creating a modified copy could mutate the original.

### New features

`PointSet.at` now supports passing in a predicate to choose between multiple points at a given position.

wordgard/table now exports the `TableMap` class, which is used to work with a table's spatial shape.

`Transaction.annotations` (an array of annotations for the transaction) is now public.

`Wordgard.findFromDOM` can now be used to get an editor instance from the editor's DOM node.

State fields, facets, compartments, effects, and annotations can now be tagged with a debug string and have more meaningful `toString` representations.

The new `Wordgard.paste` method can be used to initiate a paste into the editor.

## 0.6.2 (2026-10-20)

### Bug fixes

Fix a regression breaking all key bindings involving the Cmd/Meta key.

Fix a crash when updating the presentation of an atomically-rendered plot.

## 0.6.1 (2026-10-20)

### Bug fixes

Fix a bug that made `PointSet.at` return undefined when it shouldn't.

Fix a bug that would cause confused decoration handling when updating part of the document with multiple decoration sources.

Fix cursor positioning at the sides of bidirectional textblocks on Chrome.

## 0.6.0 (2026-10-17)

### Breaking changes

The interface to `RangeSet` and `PointSet` changed, and these are now exported from wordgard/set.

`handlePaste` handlers now get passed an `InputEvent` rather than a `ClipboardEvent`.

Dialogs are no longer shown as panels, but rather as floating elements on top of the editor.

The `close` value returned by `Dialog.show` is now a function, not an effect.

`Dialog.close` no longer exist. Instead, look up your dialog via its key with `Dialog.get`, and call the `close` method on the result.

Change sets now store plain token arrays rather than `Slice` objects. This is visible in `iterChanges` and the type's JSON representation.

`Plot.Doc.slice` now returns a token array rather than a `Slice` object.

Several clipboard-related facets that were passed their context as a separate argument lost that argument and need to take it from the slice now.

`parse.slice` no longer returns a wrapping object with a slice and context, since the context is now included in the slice.

`serialize.slice` no longer takes the slice's context as an option, but instead takes it from the slice object.

The 'scope' feature of key bindings is no longer supported.

Key binding specifications no longer allow aliases (like `s-`) for modifiers and modifier names are now case-sensitive.

`Decoration.Tag.shape.dynamic` and `.widget.dynamic` are now called `.derived`.

`TextblockMap.visualSide` no longer exists (positions at the start/end of a block are now always represented with the actual start/end position of the content).

`Facet.compute`/`computeN` have been renamed to `derive`/`deriveN`.

### Bug fixes

Fix an issue that caused submenus to immediately close when the editor in wrapped in a shadow root.

Make sure pending selection changes are used when interpreting input event ranges.

Avoid overflowing the stack when `posAtCoords` cannot find a position.

More eagerly use defining context nodes when fitting a replacement.

Fix an issue where `nodeFromDOM` could return an outdated version of the node.

Fix an issue where text inserted next to a composition would disrupt the composition.

Make sure a composition that's disrupted by content changes is cleanly terminated.

Handle Safari's outdated implementation of beforeinput events for composition.

Fix an issue where a custom selection type would get reset to a plain text selection if the browser tab lost and regained focus.

The type declarations for wordgard/doc no longer provide the wrong type for `Pos.nextSibling`/`previousSibling`.

Make sure `splitTextblock` won't try to split isolating blocks.

Fix an issue where pressing End in a table cell would take you to the next cell.

Make sure Delete/Backspace won't try to cross table cells or other isolating nodes.

Cell selections how have a `toSlice` method that produces a proper slice with their content, so that copying a cell selection does the right thing.

Fire an update with a `geometryChanged` flag when the height of the editor content changes. Makes sure the cursor stays in the right place.

### New features

The `decoratePlots` function can be used to add decorations to the content of all plots of a given type.

The wordgard/highlight-code package provides basic code block syntax highlighting.

Support paste events that affect content other than the selection.

`codeBlock` now comes with some styles to make code blocks easier to recognize.

Selection classes now have a `toSlice` method that is called to convert the selected content to a slice.

Dialogs may now specify a `tooltip` option to be positioned near a document position.

Dialogs now support a `closedBy` option that makes them close themselves for specific types of transactions.

The new `PositioningHint` object can be used to provide dialogs (or other UI elements) a suggestion of where to appear.

`Slice` objects can now hold a context array. `Slice.get` builds a slice with associated context.

The new `keyBindingHelp` extension can display the editor's active key bindings in a dialog.

`KeyBinding.lookupByDescription` can now be used to look up the key assigned to a feature.

The menu bar now displays key bindings, both in item's `title` attribute and in `aria-keyshortcuts` attributes.

`Decoration.Mark.shape` can now be used to change the way marks are rendered inside the editor.

Selections created by actions like double-clicking now don't have a direction until the first time they are extended.

The new `GardState.Field.Derived` class can be used to define derived values for a state in a way that allows you to read them via `state.field(...)`.

## 0.5.2 (2026-09-06)

### Bug fixes

Fix a bug that could cause `PointSet.create` to emit an unsorted set.

Fix inconsistent handling of empty update ranges, make sure text insert in the wrong place in the DOM gets moved.

Fix an issue where if the editor is part of a form, clicking a menu button would submit the form.

Fix an issue where missing table cells sitting before a rowspan cell sticking into the column from another column weren't fixed.

Fix an issue that caused the `Pos` resolution cache to hold on to documents that should be garbage-collected.

Disallow non-text content in code blocks.

The `enter` command will now behave more reasonable in code blocks.

Fix a bug where `posAtCoords` would return the wrong position for empty lines created with line break nodes.

Fix a bug in normal cursor position finding that caused an infinite loop.

Fix an issue where the undo history could get corrupted by transaction extenders (or corrections).

Fix an issue where input could end up in the wrong place next to widgets rendered as plain text.

Prevent native behavior for input events that would happen in ineditable parts of the DOM.

Fix a bug that caused block-joining commands to create invalid change sets in some circumstances.

### New features

`RangeSet`/`PointSet.merge` now allow masking off part of the set.

The `enterInCode` command helper function implements special Enter behavior in whitespace-preserving textblocks.

Add support for macOS-style Ctrl-k and Ctrl-y keybindings through the new `killToLineEnd` and `yankKilled` commands.

## 0.5.1 (2026-08-22)

### Bug fixes

Work around an issue where the browser moves the selection out of inline plots after the user inputs text.

Fix bad handling of change boundaries in `RangeSet.map`.

Fix a bug that caused the DOM to get corrupted when inserting content at the end of a plot rendered with multiple wrapper elements.

Make sure browsers see an additional cursor position at inline plot boundaries, so that touch drag selection stops there.

Fix a bug in `RangeSet` and `PointSet` where they wouldn't properly map positions at the very end of the document.

### New features

Range sets now have a `merge` method.

## 0.5.0 (2026-08-14)

### Breaking changes

`deleteEmptyTextblock` is now called `deleteEmptyPlot` and can delete empty inline plots.

Drop support for `Plot.Spec.cursorInsideBounds` (making it the default behavior).

### Bug fixes

Fix backspacing out leaf nodes on Chrome Android.

Fix an issue where change fitting would sometimes move insertions out of parent plots for no reason.

Fix a number of bugs in cursor position normalization.

Snap input ranges reported by browser events to the selection if normalizing them yields a selection endpoint.

Make sure typing into an empty inline plot doesn't replace the whole plot.

Fix a bug that caused `domAtPos` to fail to properly enter plots with extra wrappers around their content.

Support selection by touch in positions that the native browser selection doesn't handle.

### New features

Cursor height, color, slant, and thickness now tries to follow the style of the content that would be inserted when typing at the cursor position.

Nodes now have direct `isInline`/`isBlock` getters.

## 0.4.0 (2026-08-10)

### Breaking changes

Drop support for `Widget.Spec.handleEvent`, which was unreliable, and provide `propagateEvent` instead.

### Bug fixes

Fix an issue in the handling of inline nodes with content.

Fix a crash in `parse.slice` when running into multiple block elements that don't match any parse rule.

Make autocapitalization work better on iOS and Android by not handling Enter and Backspace on the key event level.

Fix an issue where comparing attributes would sometimes fail to pick up changes.

Make the link button work properly when the document was changed while the link dialog was open.

Fix bug where `TableMap` refused to read tables with marks.

Fix an issue where range decoration updates sometimes don't affect the rendered document after a document change.

Fix an issue where point decorations affecting the node after the point would sometimes get dropped when replacing content before the node.

Make sure tag widgets at end of or after a plot get updated when the plot's tag changes.

Fix a crash when a correction matched a text node that was merged to an adjacent node by the change.

Mark widgets and atom nodes inside the editor as uneditable to avoid odd editing behavior.

### New features

`Widget.Spec.inFlow` can now be used to indicate that a widget isn't part of the regular document flow.

The new `codeBlockLanguage` extension bundle allows you to add code block language selection to your configuration.

Widget `render` methods now receive the editor instance as second argument.

`codeBlockLanguage` now provides a key binding to select the current block's language.

`Plot.iterate` can now iterate backwards if given a start position above the end position.

## 0.3.1 (2026-07-16)

### Bug fixes

Fix an issue where mouse selection on an uneditable instance would update the state selection but not the DOM selection.

Avoid confusion about selection and deletion ranges when Android voice typing or a sloppy virtual keyboard fires a burst of input events.

### New features

Plots now have a `contentEq` method to compare only their content.

## 0.3.0 (2026-07-14)

### Breaking changes

Checking for plot atomicity should now be done with `state.isAtom`.

### Bug fixes

Fix an issue that broke the heading/paragraph block style key bindings.

No longer crash when an update touches part of an atomic plot.

Fix a bug that could prevent range wrapper decorations from properly redrawing.

Fix an issue that caused widgets at the end of the document to not be updated properly.

Fix a bug that broke updates when both point and range decorations changed.

Fix a crash in vertical cursor motion in an inline document.

Make forward cursor motion at line wrapping points eagerly go to the next line instead of first moving after the line-wrapped space.

Properly disable a lot of commands and menu items when the editor is read-only.

### New features

Change sets now have `extend` and `clip` methods that can be used to grow or shrink their extent.

`Wordgard.transactionListener` provides a way to listen in on transactions synchronously, as they are dispatched.

## 0.2.0 (2026-07-09)

### Breaking changes

Flip the order of the first two arguments to `ChangeSet.transform` so that it aligns with the static `transform` function.

Corrections no longer get access to the editor state.

### New features

`Correction.check` can now be used to directly apply corrections for a given set of changes.

`collab.transformUpdate` can be used for server-side change transformation.

wordgard/collab now includes support for applying corrections to changes it transforms.

## 0.1.2 (2026-07-09)

### Bug fixes

Make it possible to override the vertical sticky position of panels with CSS.

Fix incorrect results returned by `coordsAtPos` on line wrap points in Safari.

Fix issue where cutting could produce a broken document.

Fix `ChangeSet.fromJSON`, which was very broken.

## 0.1.1 (2026-07-05)

### Bug fixes

Clicking the link button when the link dialog is already open will now close it.

Work around d.ts bundler issue that caused the types of some fields in the `Pos` namespace to be incorrect in the output.

Fix a bug that caused the definition of the `link` namespace to be incorrectly tree-shaken.

### New features

Add a `Dialog.close` function for closing a dialog by class.

## 0.1.0 (2026-07-02)

### Breaking changes

First numbered release.

