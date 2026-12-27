# Weather

> **Payment wires:** paid endpoints accept **x402** and **MPP** (Machine Payments Protocol) on the same 402 (`/api/pricing` marks the few exceptions); see [[Paying with x402]] and [[Paying with MPP]].

Weather an agent can act on, one call at a time: current conditions anywhere, the forecast and the windows inside it, the odds of frost or heavy rain, energy output, sea state, flood and climate risk. Every tool takes coordinates or a place name, and every answer names its source and the time it was read. Prices are on each tool's page and on [`/api/pricing`](https://agent402.tools/api/pricing).

## Start here

- **Current weather:** [`weather-current`](https://agent402.tools/tools/weather-current) (`GET /api/weather-current?place=Paris`). On the hosted MCP connector it is the flagship `weather.current`.
- **Many sites at once:** [`weather-risk-brief`](https://agent402.tools/tools/weather-risk-brief) (`POST /api/weather-risk-brief` with `{"sites": [...]}`) reads the week ahead for each site (the daily forecast, hour-by-hour frost, heat, gust, rain and snow checks, air quality, the same dates a year earlier and the odds of heavy rain), scores each site 0 to 100 and ranks them. It is priced per site.

## The rest of the family

| Question | Tool |
|---|---|
| The forecast, daily or hourly | [`weather-daily`](https://agent402.tools/tools/weather-daily), [`weather-hourly`](https://agent402.tools/tools/weather-hourly) |
| Hours that meet your rain, wind and temperature limits | [`weather-window`](https://agent402.tools/tools/weather-window) |
| Frost, heat, wind and rain rules against the forecast | [`weather-thresholds`](https://agent402.tools/tools/weather-thresholds) |
| The chance of crossing a threshold | [`weather-probability`](https://agent402.tools/tools/weather-probability) |
| How far to trust the forecast | [`forecast-accuracy`](https://agent402.tools/tools/forecast-accuracy), [`forecast-skill`](https://agent402.tools/tools/forecast-skill) |
| Heating, cooling and growing degree days | [`degree-days`](https://agent402.tools/tools/degree-days) |
| Solar and wind output | [`solar-forecast`](https://agent402.tools/tools/solar-forecast), [`wind-power-forecast`](https://agent402.tools/tools/wind-power-forecast) |
| Waves, swell and sea windows (planning, not navigation) | [`marine-forecast`](https://agent402.tools/tools/marine-forecast) |
| Air quality | [`air-quality-forecast`](https://agent402.tools/tools/air-quality-forecast) |
| River flood outlook (model output, not an official warning) | [`flood-outlook`](https://agent402.tools/tools/flood-outlook) |
| The past against the normal, and projections to 2050 | [`weather-anomaly`](https://agent402.tools/tools/weather-anomaly), [`climate-projection`](https://agent402.tools/tools/climate-projection) |

Skill packs run several in one call: [`weather-brief`](https://agent402.tools/skills/weather-brief), [`energy-weather`](https://agent402.tools/skills/energy-weather) and [`marine-weather`](https://agent402.tools/skills/marine-weather).

## Calling one

```bash
curl -i "https://agent402.tools/api/weather-current?place=Chicago"
```

The first answer is a 402 naming the price; any x402 or MPP client pays it and retries. On the hosted MCP connector, `catalog.find` with "frost forecast" or "flood forecast" returns the tool with its input schema, and `catalog.call` runs it.

More: [agent402.tools/weather](https://agent402.tools/weather) and the guide [Weather for AI agents](https://agent402.tools/guides/weather-for-agents).

Weather data by Open-Meteo.com (CC BY 4.0).
