# ADR 0021: Approvals that show the element, and ids that hold it

- Status: Run for the first time on 2026-12-28 (see `docs/STATUS.md`)
- Date: 2026-12-25
- Changes: the element ids of ADR 0017

## Context

The card for `browser.click` showed an id such as `e-3f…-1`. A person could not tell from it what they agreed
to. The id was weak as well: it left out the query of the address, where a form is sent and the words written
on a button that has an `aria-label`. Buttons that looked the same were told apart by their order alone, so
after a new row the approved "second Delete" was the one of another row.

## Decision: the id

- **An id is a digest of everything the card shows:** the full address of the page, the kind, the label, the
  words written on it where the label says something else, the type, and where a link or a form leads.
- **What looks the same is told apart by its row first.** The words of the row or list item are added. Only where
  those are the same too do the place and the number of such elements count, so one more changes the id.
- **160 bits instead of 96,** because the page chooses what goes in and could search for two with the same id.
- When any of it changes, the answer is `element_changed` and nothing is pressed. That is asked again when
  the button can be pressed, because one that is covered or disabled at first is waited for. Once the mouse is
  over it the element itself must be the same, and the words of its row must all still be there in their order.
  More words may come in, because a row may show more under the mouse. When the element is not found while the
  mouse of an earlier press is still on the page, the mouse is taken away and it is looked for once more.

## Decision: the card

- **The description comes from what the browser read, never from the agent.** The server looks the id up in the
  session's ten newest readings and works it out again from the description. One that does not fit is not shown.
- **The approval and its digest stay as they are.** The digest covers the action, the action names the id, and
  the id covers the description.
- **An element that is not found is said to be unknown,** and the card advises to refuse. Approving is still
  possible: the driver presses nothing whose id it does not find.
- The page's words stand in quotes, on one line, without control and direction characters. The card says whose
  they are.

## Consequences

- Ids from before this are not found any more. The agent has to read the page again, and an approval that is
  still open for one ends in `element_changed`.
- A page whose address or row text changes by itself, such as "2 minutes ago", causes more `element_changed`.
  That fails on the safe side.
- `DriverElement` has a method Playwright does not have, `surroundings`, and its `click` is given `again`, the
  way to ask for the element once more. A Playwright launcher has to add both.
- Not covered: what a page's script does when a button is pressed. The address on the card is what the markup
  says. Labels are cut at 200 characters and addresses at 2,000, and what comes after is not compared.
- A row that takes words away under the mouse, such as a date that makes room for buttons, ends in
  `element_changed` too.
- Not covered either: a row or a button that changes and changes back while the elements are read, and a changed
  row whose old words are all still there in their order, such as "2" that became "5" where "2 days ago" came in
  behind it. Of a long row only the part that is shown is compared.
- `desktop.click` always shows the warning, because nothing reads a desktop's elements yet.
