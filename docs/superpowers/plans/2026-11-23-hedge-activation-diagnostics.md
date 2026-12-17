# Hedge activation diagnostics

1. Capture the exact threshold and signal checks already made inside checkHedgeActivation, and keep the latest result per bot and position.
2. Expose the latest check via an owner-scoped bot endpoint. Save the successful activation check on the existing hedge session.
3. Render the diagnostics on the expanded hedge bot card and its recorded activation on the pair card.
4. Verify thresholds and unavailable states, run Go and frontend suites, and build the frontend.
