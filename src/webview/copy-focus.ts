/**
 * Where the reader's typing stays while a copy control is used.
 *
 * Every control in the transcript that copies is a `<button>`, and the default
 * action of a press on one is to take focus. The chat's keys do not hand a
 * printable key back from a focused button - `chat.tsx` leaves those to whatever
 * owns them - so letting that happen strands the composer: the caret is gone,
 * nothing is moved back, and everything typed after a copy is dropped. The
 * reader is left in a state they cannot type out of without clicking the box.
 *
 * A copy is a one-shot action with no keys of its own, so its press is denied.
 * Focus never leaves the reader's place, the caret stays where it was, and the
 * transcript is not moved. Keyboard use is untouched: tabbed to the control, it
 * still takes focus and Enter still copies.
 */

/** The press of a copy control: denied, so its focus-taking never happens. */
export const copyPress = (event: { preventDefault(): void }): void =>
{
  event.preventDefault()
}

/** Marks a control whose press must not take focus, and whose copy is one-shot. */
export const COPY_CONTROL_ATTRIBUTE = "data-copy-control"