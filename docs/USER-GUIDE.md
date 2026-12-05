# Asking SyteLine questions with the assistant

For the people who use the assistant day to day: customer service, planners, buyers, managers. Your administrator has already connected it to SyteLine.

## What you can ask

Ask the way you'd ask a colleague. Use order, customer, item, job or PO numbers when you have them; names work too.

| You want to know | Try asking |
|---|---|
| Where an order is | "Where is order 3971?" or "Status of the order with customer PO 4471-B" |
| Whether you can ship | "Can we ship 50 FA-20000 this week?" or "When can we promise 61 FA-20000?" |
| What's late | "What's late for Gilmore?", "Which orders are past due?", "What falls due in the next 2 weeks?" |
| A customer's credit | "Can Gilmore buy more? What do they owe?" |
| Which POs to chase | "Which late POs are holding up customer orders?" or "What's late from Acme Spokes?" |
| How a job is going | "How is job 137 doing?" or "Which jobs are late?" |
| What shipped | "Has order 3971 shipped? Tracking number?" |
| Whether a report or utility ran | "Did the AR aging report run? Did anything fail overnight?" |
| Anything else in SyteLine | "Show me the open lines on order 3971 with their warehouse", "List items in product code FA" |

Tips:

- **Say the date** if you mean one other than today: "as of 15 January".
- **Names are fine.** If a name matches more than one customer or vendor, the assistant lists them and asks which you mean. Pick one, or give the number.
- **Ask it to show its working** ("which records did you use?") when an answer matters.
- Long lists are cut short. Narrow by customer, item, warehouse or date if you need everything.

## Making changes

Depending on your role, the assistant may be able to change orders, customers, items, jobs or POs. Before any change it shows you **what will change and the new values**, and waits for you to say yes. Read it before you approve. Nothing is saved if you say no.

It works through SyteLine's own business rules, but not the screen's. Things a form fills in for you, such as a default price or warehouse, may not be filled in. Changing existing lines is safer than adding new ones. Check new lines in SyteLine afterwards.

## Running reports and utilities

If your role allows it, the assistant can queue a background task, such as a report, the same as pressing Print on a report form. It shows you the task and its settings and waits for your yes. The task runs on the server a little later, so the assistant gives you a task number; ask "has task 402 finished?" to check, and it tells you whether it succeeded, how long it took, and the error if it failed. Reports come out wherever SyteLine normally sends them, not in the chat.

The easiest way to get a report's settings right is to say "run it like last time": the assistant copies them from an earlier run.

## What it can't see or change, and why

You may get an answer like "that isn't available to me". That's on purpose, not a fault.

| It won't | Why |
|---|---|
| Show passwords, sign-in or security settings | Nobody needs them in a chat |
| Show employee, payroll or bank details, such as SSNs, salaries, bank account and routing numbers, or card numbers | Whatever the assistant reads ends up in the chat, and personal data shouldn't land there by accident. Your administrator can allow it for roles that need it, such as HR |
| Show costs and margins, if you're set up for customer service | You quote prices, not costs |
| Change a customer's credit limit, credit hold, terms or currency, if you're set up for customer service | Credit decisions belong with credit control |
| Delete records, in most roles | A deletion can't be undone from the chat |
| See or do more than your own SyteLine login allows | Your SyteLine permissions always apply, even when the assistant's role would allow more |

When a field is hidden, the assistant says so. It won't treat a hidden value as zero or blank. If an answer seems to be missing something, ask "is anything hidden from you here?"

## When it says no, or gets stuck

| It says | Do this |
|---|---|
| "...is hidden by this server's access policy" or "...holds personal, payroll or bank data" | Look it up in SyteLine yourself, or ask your administrator if your role needs it |
| "...does not allow changes to..." or "...lets the assistant read ... but not change it" | Make the change in SyteLine, or ask whoever owns it (e.g. credit control) |
| "More than one customer matches" | Pick one from the list it gives, or give the number |
| "No customer has the number or a name containing..." | Check the spelling, try part of the name, or give the number |
| "the user's session limit is reached" | You're signed in to SyteLine somewhere else with the same login. Close that session, or wait a few minutes and try again |
| "did not answer within 60 seconds" | Ask a narrower question (one customer, one item, a shorter date range). If it was a change, **check in SyteLine whether it saved** before asking again |
| An answer that looks wrong | Ask it which records it used and check one in SyteLine. Tell your administrator if it's still wrong |

## Good habits

- Treat answers as a fast first look. Check anything you'll promise a customer, or act on, in SyteLine.
- Don't paste passwords or personal data into the chat. The assistant never needs your password; it's already signed in.
- Your questions and any changes are recorded in an audit log, under your name where you sign in as yourself.
