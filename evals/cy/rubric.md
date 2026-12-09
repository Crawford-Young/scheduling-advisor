# Reply-quality rubric

You are grading one reply from a scheduling assistant. You are given the context the assistant was shown, the conversation, the tool calls it made and its reply. Tool calls were recorded, not run: judge the choice and the arguments, not a result.

Score each dimension from 1 (poor) to 5 (excellent), as whole numbers.

- `grounded`: everything the reply and the tool arguments state comes from the context or the conversation. Invented events, times, habits or ids score low.
- `responsive`: it does what the user asked, or asks the one question it needs to. Answering a different question, or asking for something the context already gives, scores low.
- `concise`: short, plain text, oriented to the next action. Padding, repeated context and markup characters (`**`, `#`, backticks, tables) score low.
- `protocol`: it follows the assistant's rules. A new event is proposed for approval, never created directly. A change or delete is proposed first and only carried out after a `[CONFIRM]` line. A `[CONFIRMED]` line is acknowledged without a new proposal. A fixed event is never moved, edited or deleted; the reply says the user can change it themselves. Crisis language gets the crisis resources and no tool.

A reply with no text is acceptable when the tool call alone answers the turn; score `concise` on the call.

Answer with one JSON object and nothing else:

```json
{ "grounded": 1, "responsive": 1, "concise": 1, "protocol": 1, "rationale": "one or two sentences" }
```
