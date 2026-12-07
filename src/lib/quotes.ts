// The top bar's rotating lines (cybond-specs#35): mostly real philosophy, some
// original joke lines. Real quotes are public-domain authors only, in the wording
// of a public-domain translation named in `source`, so each one can be checked.
// Add a real quote only when its wording and author are certain; a misattributed
// internet quote does more harm than a short list.

/** A real quote, attributed, with the work (and translator) it is taken from. */
export interface RealQuote {
  readonly kind: 'real'
  readonly text: string
  readonly author: string
  readonly source: string
}

/** An original line in a dry, absurd news-ticker tone; it has no author. */
export interface JokeLine {
  readonly kind: 'joke'
  readonly text: string
}

export type Quote = RealQuote | JokeLine

/** No line runs longer than this, so the full text stays readable in a tooltip and a name. */
export const QUOTE_TEXT_MAX_LENGTH = 140

/** The owner's mix: about 80% real quotes, 20% joke lines. */
export const JOKE_SHARE_TARGET = 0.2

function real(text: string, author: string, source: string): RealQuote {
  return { kind: 'real', text, author, source }
}

function joke(text: string): JokeLine {
  return { kind: 'joke', text }
}

const SENECA = 'Seneca'
const MARCUS = 'Marcus Aurelius'
const EPICTETUS = 'Epictetus'
const LAO_TZU = 'Lao Tzu'
const CONFUCIUS = 'Confucius'
const THOREAU = 'Henry David Thoreau'
const EMERSON = 'Ralph Waldo Emerson'
const MONTAIGNE = 'Michel de Montaigne'
const FRANKLIN = 'Benjamin Franklin'
const SHAKESPEARE = 'William Shakespeare'

const LETTERS = 'Moral Letters to Lucilius'
const GUMMERE = 'tr. Gummere'
const MEDITATIONS = 'Meditations'
const LONG = 'tr. George Long'
const TAO_TE_CHING = 'Tao Te Ching'
const ANALECTS = 'Analects'
const LEGGE = 'tr. James Legge'
const WALDEN = 'Walden'
const SELF_RELIANCE = 'Self-Reliance'
const POOR_RICHARD = "Poor Richard's Almanack"

const REAL_QUOTES: readonly RealQuote[] = [
  real('While we are postponing, life speeds by.', SENECA, `${LETTERS} 1, ${GUMMERE}`),
  real('Nothing, Lucilius, is ours, except time.', SENECA, `${LETTERS} 1, ${GUMMERE}`),
  real('We suffer more often in imagination than in reality.', SENECA, `${LETTERS} 13, ${GUMMERE}`),
  real(
    'It is not that we have a short space of time, but that we waste much of it.',
    SENECA,
    'On the Shortness of Life 1, tr. Basore',
  ),
  real('Everywhere means nowhere.', SENECA, `${LETTERS} 2, ${GUMMERE}`),
  real(
    'Begin at once to live, and count each separate day as a separate life.',
    SENECA,
    `${LETTERS} 101, ${GUMMERE}`,
  ),
  real(
    'When a man does not know what harbour he is making for, no wind is the right wind.',
    SENECA,
    `${LETTERS} 71, ${GUMMERE}`,
  ),
  real(
    'Wherever there is a human being there is an opportunity for a kindness.',
    SENECA,
    'On the Happy Life 24, tr. Basore',
  ),
  real(
    'Such as are thy habitual thoughts, such also will be the character of thy mind; for the soul is dyed by the thoughts.',
    MARCUS,
    `${MEDITATIONS} V.16, ${LONG}`,
  ),
  real(
    'No longer talk at all about the kind of man that a good man ought to be, but be such.',
    MARCUS,
    `${MEDITATIONS} X.16, ${LONG}`,
  ),
  real(
    'Do not act as if thou wert going to live ten thousand years. Death hangs over thee. While thou livest, while it is in thy power, be good.',
    MARCUS,
    `${MEDITATIONS} IV.17, ${LONG}`,
  ),
  real(
    'If thou art pained by any external thing, it is not this thing that disturbs thee, but thy own judgement about it.',
    MARCUS,
    `${MEDITATIONS} VIII.47, ${LONG}`,
  ),
  real(
    'Occupy thyself with few things, says the philosopher, if thou wouldst be tranquil.',
    MARCUS,
    `${MEDITATIONS} IV.24, ${LONG}`,
  ),
  real(
    'Since it is possible that thou mayest depart from life this very moment, regulate every act and thought accordingly.',
    MARCUS,
    `${MEDITATIONS} II.11, ${LONG}`,
  ),
  real(
    'Every man lives only this present time, which is an indivisible point.',
    MARCUS,
    `${MEDITATIONS} III.10, ${LONG}`,
  ),
  real(
    'Nowhere either with more quiet or more freedom from trouble does a man retire than into his own soul.',
    MARCUS,
    `${MEDITATIONS} IV.3, ${LONG}`,
  ),
  real(
    'Men are disturbed, not by things, but by the principles and notions which they form concerning things.',
    EPICTETUS,
    'Enchiridion 5, tr. Elizabeth Carter',
  ),
  real(
    'There are things which are within our power, and there are things which are beyond our power.',
    EPICTETUS,
    'Enchiridion 1, tr. Higginson',
  ),
  real(
    'Demand not that events should happen as you wish; but wish them to happen as they do happen, and you will go on well.',
    EPICTETUS,
    'Enchiridion 8, tr. Higginson',
  ),
  real(
    'No great thing is created suddenly, any more than a bunch of grapes or a fig.',
    EPICTETUS,
    `Discourses I.15, ${LONG}`,
  ),
  real(
    'First say to yourself what you would be: and then do what you have to do.',
    EPICTETUS,
    `Discourses III.23, ${LONG}`,
  ),
  real(
    'The journey of a thousand li commences with a single step.',
    LAO_TZU,
    `${TAO_TE_CHING} 64, ${LEGGE}`,
  ),
  real(
    'He who knows other men is discerning; he who knows himself is intelligent.',
    LAO_TZU,
    `${TAO_TE_CHING} 33, ${LEGGE}`,
  ),
  real('He who is satisfied with his lot is rich.', LAO_TZU, `${TAO_TE_CHING} 33, ${LEGGE}`),
  real(
    "When the work is done, and one's name is becoming distinguished, to withdraw into obscurity is the way of Heaven.",
    LAO_TZU,
    `${TAO_TE_CHING} 9, ${LEGGE}`,
  ),
  real(
    'Sincere words are not fine; fine words are not sincere.',
    LAO_TZU,
    `${TAO_TE_CHING} 81, ${LEGGE}`,
  ),
  real(
    'When you know a thing, to hold that you know it; and when you do not know a thing, to allow that you do not know it;—this is knowledge.',
    CONFUCIUS,
    `${ANALECTS} II.17, ${LEGGE}`,
  ),
  real(
    'What you do not want done to yourself, do not do to others.',
    CONFUCIUS,
    `${ANALECTS} XV.23, ${LEGGE}`,
  ),
  real(
    'Learning without thought is labour lost; thought without learning is perilous.',
    CONFUCIUS,
    `${ANALECTS} II.15, ${LEGGE}`,
  ),
  real(
    'To have faults and not to reform them,—this, indeed, should be pronounced having faults.',
    CONFUCIUS,
    `${ANALECTS} XV.29, ${LEGGE}`,
  ),
  real(
    'When I walk along with two others, they may serve me as my teachers.',
    CONFUCIUS,
    `${ANALECTS} VII.21, ${LEGGE}`,
  ),
  real('To go beyond is as wrong as to fall short.', CONFUCIUS, `${ANALECTS} XI.15, ${LEGGE}`),
  real(
    'Do not be desirous to have things done quickly; do not look at small advantages.',
    CONFUCIUS,
    `${ANALECTS} XIII.17, ${LEGGE}`,
  ),
  real(
    'If a man keeps cherishing his old knowledge, so as continually to be acquiring new, he may be a teacher of others.',
    CONFUCIUS,
    `${ANALECTS} II.11, ${LEGGE}`,
  ),
  real(
    'I went to the woods because I wished to live deliberately.',
    THOREAU,
    `${WALDEN}, Where I Lived, and What I Lived For`,
  ),
  real(
    'Our life is frittered away by detail.',
    THOREAU,
    `${WALDEN}, Where I Lived, and What I Lived For`,
  ),
  real('Simplify, simplify.', THOREAU, `${WALDEN}, Where I Lived, and What I Lived For`),
  real('As if you could kill time without injuring eternity.', THOREAU, `${WALDEN}, Economy`),
  real('The mass of men lead lives of quiet desperation.', THOREAU, `${WALDEN}, Economy`),
  real(
    'Time is but the stream I go a-fishing in.',
    THOREAU,
    `${WALDEN}, Where I Lived, and What I Lived For`,
  ),
  real(
    'If you have built castles in the air, your work need not be lost; that is where they should be. Now put the foundations under them.',
    THOREAU,
    `${WALDEN}, Conclusion`,
  ),
  real(
    'It is not enough to be industrious; so are the ants. What are you industrious about?',
    THOREAU,
    'Letter to H. G. O. Blake, 1857',
  ),
  real(
    'I never found the companion that was so companionable as solitude.',
    THOREAU,
    `${WALDEN}, Solitude`,
  ),
  real('A foolish consistency is the hobgoblin of little minds.', EMERSON, SELF_RELIANCE),
  real('Nothing can bring you peace but yourself.', EMERSON, SELF_RELIANCE),
  real('Trust thyself: every heart vibrates to that iron string.', EMERSON, SELF_RELIANCE),
  real('The years teach much which the days never know.', EMERSON, 'Experience'),
  real(
    'Write it on your heart that every day is the best day in the year.',
    EMERSON,
    'Works and Days',
  ),
  real('Nothing great was ever achieved without enthusiasm.', EMERSON, 'Circles'),
  real('The ancestor of every action is a thought.', EMERSON, 'Spiritual Laws'),
  real(
    'The utility of living consists not in the length of days, but in the use of time.',
    MONTAIGNE,
    'Essays I.19, tr. Charles Cotton',
  ),
  real('What do I know?', MONTAIGNE, 'His motto, "Que sais-je?", Essays II.12'),
  real('Lost time is never found again.', FRANKLIN, POOR_RICHARD),
  real('Well done is better than well said.', FRANKLIN, POOR_RICHARD),
  real(
    "Dost thou love life? Then do not squander time, for that's the stuff life is made of.",
    FRANKLIN,
    POOR_RICHARD,
  ),
  real(
    'Early to bed and early to rise, makes a man healthy, wealthy, and wise.',
    FRANKLIN,
    POOR_RICHARD,
  ),
  real('You may delay, but time will not.', FRANKLIN, 'The Way to Wealth'),
  real(
    'For one swallow does not make a summer, nor does one day.',
    'Aristotle',
    'Nicomachean Ethics I.7, tr. W. D. Ross',
  ),
  real(
    'You cannot step twice into the same rivers; for fresh waters are ever flowing in upon you.',
    'Heraclitus',
    'Fragment 41, tr. John Burnet',
  ),
  real(
    'The beginning is the most important part of any work.',
    'Plato',
    'Republic II, tr. Benjamin Jowett',
  ),
  real(
    'The life which is unexamined is not worth living.',
    'Socrates',
    "Plato's Apology, tr. Benjamin Jowett",
  ),
  real(
    'All the unhappiness of men arises from one single fact, that they cannot stay quietly in their own chamber.',
    'Blaise Pascal',
    'Pensées 139, tr. W. F. Trotter',
  ),
  real(
    'Better three hours too soon than a minute too late.',
    SHAKESPEARE,
    'The Merry Wives of Windsor II.ii',
  ),
  real('I wasted time, and now doth time waste me.', SHAKESPEARE, 'Richard II V.v'),
]

// Original writing for Cybond; none is taken from a game or any other source.
const JOKE_LINES: readonly JokeLine[] = [
  joke('Local man schedules time to schedule time.'),
  joke('Calendar reports record number of Tuesdays this week; experts baffled.'),
  joke('Area woman’s to-do list achieves sentience, adds “rest” to itself.'),
  joke('Quarterly planning meeting plans next quarterly planning meeting.'),
  joke('Snooze button files for overtime.'),
  joke('Study finds nine in ten deadlines closer than they appear.'),
  joke('Lunch break spotted near noon, quickly retreats.'),
  joke('Man who said “five more minutes” enters fourth hour.'),
  joke('Weekend confirms it will arrive on Saturday as usual; critics unconvinced.'),
  joke('Inbox reaches zero, briefly glimpses the void.'),
  joke('Recurring event recurs again, sources confirm.'),
  joke('Nation’s clocks agree to keep going, for now.'),
  joke('Morning person and night person agree to meet at noon; neither shows.'),
  joke('Productivity expert’s nap runs long, is reclassified as research.'),
  joke('Free afternoon found under a stack of reminders; owner notified.'),
  joke('Habit tracker tracks itself, reports strong streak.'),
]

/** Every line the top bar can show: the real quotes, then the joke lines. */
export const QUOTES: readonly Quote[] = [...REAL_QUOTES, ...JOKE_LINES]

/** The line as shown and read out: a real quote ends with an em dash and its author. */
export function quoteLabel(quote: Quote): string {
  return quote.kind === 'real' ? `${quote.text} — ${quote.author}` : quote.text
}
