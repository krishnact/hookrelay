#!/bin/bash
python webhook_loadtest.py \
  --template payload.json.j2 \
  --endpoint https://warden.axquotes.com/webhook/obyw/default/stresstest \
  --header "Authorization: Bearer YOUR_TOKEN" \
  --receive-port 8081 \
  --receive-path /stressTest \
  --rate 1 \
  --step 10 \
  --concurrency 500 \
  --drain 30