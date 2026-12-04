# ADR-0002 Keep lifetime statistics independent of review context

- **Status** accepted
- **Date** 2026-12-04

## Decision

Store project observations and judgments by request ID in local SQLite so lifetime counts survive session boundaries and the review model’s evidence limits.

## Why

The model needs only a recent sample to review each run. A lifetime count needs every observation the extension has collected, even after it falls out of the model’s sample. An observation can also survive a failed review. Keeping it allows usage totals to include that request and keeps the estimated hit rate limited to valid judgments.

Pi session files can share request history when a user forks a session. Importing by ID makes a bounded baseline scan repeatable and avoids counting the copied request again. Importing existing judgments gives the statistics a baseline without spending another model request for each old observation. Per-finding evidence is available as new reviews are recorded.

## Looks like a bug when

The lifetime totals include requests older than the rolling report window. The observed total can exceed the assessed total, and finding counts start with reviews recorded by this version.
