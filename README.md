# runfitwell-trainer-dashboard
Read-only trainer availability dashboard for RunFitWell, hosted on GitHub Pages.

## What it does
- **Availability** (`#availability`): a day timeline (5:30 AM to 8 PM) with every trainer stacked in rows. Busy time is a dark block with the event title and time, free time is white, amber marks shared free time. Click a block or a name for the day's events.
- **Admin** (`#admin`): add or remove trainers in the shared roster (`roster.json`), check a trainer's calendar, publish the roster to GitHub, and manage GitHub editors.
- **Help** (`#help`): setup notes (Google Cloud, hosting).

## How access works
- Sign-in is Google only. The signed-in account reads each trainer's calendar, so every calendar must be shared with that account ("See all event details").
- While the Google consent screen is in Testing, only listed **test users** can sign in (Google Cloud, Google Auth Platform, Audience).
- Publishing the roster writes `roster.json` to `main` through the GitHub API, so it needs a GitHub token with write access to this repository. A fine-grained token limited to this repository with **Contents: Read and write** is enough. The token stays in the browser that pasted it.
- Adding a trainer also emails them calendar-sharing instructions through the Gmail API (scope `gmail.send`), sent from the signed-in account.

## Files
- `index.html`: the whole app.
- `roster.json`: the shared roster that everyone sees.
