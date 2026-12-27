# Agent402

Agent402 gives Claude a set of live data and document tools, each named for its job. Live data comes straight from its source, with the time it was read.

## What it does

- Current weather, hourly and daily forecasts, air quality and US weather alerts for any place on Earth; find a place's coordinates and timezone.
- Turn a PDF at a public link into markdown.
- Read a web page as markdown, in a real browser when the page needs JavaScript.
- Transcribe a recording (up to 4 minutes) to text, with the detected language. Model-backed: the transcript is AI-generated, so check names and figures that matter.
- The US Treasury yield curve and its daily history.
- Convert an amount between currencies at European Central Bank reference rates.
- Look up a company's SEC filings by ticker, or search SEC filings by text.
- Recent earthquakes and upcoming public holidays.
- Find one of these tools by keyword (tools.search) and check your balance and today's spend (credits.balance).

## Tools

- `weather.current`: Current weather
- `weather.daily`: Daily weather forecast
- `weather.hourly`: Hourly weather forecast
- `weather.alerts_us`: US weather alerts
- `weather.air_quality`: Air quality
- `place.lookup`: Find a place
- `pdf.markdown`: PDF to markdown
- `web.read`: Read a web page
- `browser.render`: Read a page in a browser
- `audio.transcribe`: Transcribe a recording (model-backed)
- `treasury.yield_curve`: US Treasury yield curve
- `treasury.yield_history`: US Treasury yield history
- `currency.convert`: Convert currency
- `sec.company_lookup`: SEC company lookup
- `sec.filings`: SEC filings
- `sec.search`: Search SEC filings
- `earthquakes.recent`: Recent earthquakes
- `holidays.upcoming`: Upcoming holidays
- `tools.search`: Find one of these tools by keyword (free)
- `credits.balance`: Your balance and today's spend against the cap (free)

## How to get it

This plugin is the package Agent402 submits to the connector directory. It is not listed in this repository's marketplace file (`.claude-plugin/marketplace.json`), because that file installs the general Agent402 plugin, which registers a server under the same name. To try it from a checkout of the repository:

```
claude --plugin-dir ./plugins/agent402-directory
```

Its server answers 401 until you sign in: in Claude Code run `/mcp`, choose `agent402` and sign in with the email that holds your Agent402 credits.

## What it connects to

The plugin adds one MCP server, https://agent402.tools/mcp/claude, run by Havok Holdings LLC. It runs no local code, hooks or scripts. Each tool call sends only that tool's inputs (a place, a link, a ticker, a search text) to agent402.tools, which reads the public source the tool names and answers; for a transcript, agent402.tools sends the recording to a speech-to-text model run by an outside provider, as /privacy describes. Nothing reads your conversation, files or memory.

## How paying works

Sign in with the email that holds your Agent402 credits and set a daily cap for this app. Each paid call is drawn from your prepaid credits under that cap, only when it succeeds, and each answer says what it charged; tools.search and credits.balance are free. Buy credits at https://agent402.tools/credits; change the cap or disconnect at https://agent402.tools/credits/account.

## Support, privacy and license

Support: help@agent402.tools. Security reports: security@agent402.tools. Privacy policy: https://agent402.tools/privacy. Terms: https://agent402.tools/terms. AGPL-3.0-or-later. Published by Havok Holdings LLC.
