# Redis / BullMQ Commands

```bash
# Alias (adjust docker binary path if needed)
alias redcli='docker exec stocks-executor-redis redis-cli'
```

Queues in `src/queues/queueRegistry.ts`:

- `signal-fanout` (created, currently unused by scheduler/workers)
- `trade-execution`
- `trade-monitor`
- `trade-reconciliation`
- `notification`
- `token-renewal`
- `ip-sync`

BullMQ 5 wait lists use `wait`, not `waiting`.

```bash
# 1. List ALL BullMQ keys
redcli KEYS 'bull:*'

# 2. List all queues (meta keys)
redcli KEYS 'bull:*:meta'

# 3. Check jobs by state
redcli LRANGE 'bull:trade-execution:wait' 0 -1
redcli LRANGE 'bull:trade-execution:active' 0 -1
redcli ZRANGE 'bull:trade-execution:completed' 0 -1
redcli ZRANGE 'bull:trade-execution:failed' 0 -1
redcli ZRANGE 'bull:trade-execution:delayed' 0 -1

# Same pattern for:
# trade-monitor, trade-reconciliation, notification, token-renewal, ip-sync

# 4. Inspect a specific job
redcli HGETALL 'bull:token-renewal:<jobId>'

# 5. User tokens
redcli GET 'token:2'
redcli TTL 'token:2'
redcli KEYS 'token:*'

# 6. IP whitelist cache
redcli GET 'ip:status:2'
```

| State     | Redis type | Command  |
| --------- | ---------- | -------- |
| wait      | List       | `LRANGE` |
| active    | List       | `LRANGE` |
| completed | Sorted Set | `ZRANGE` |
| failed    | Sorted Set | `ZRANGE` |
| delayed   | Sorted Set | `ZRANGE` |

```bash
# Dump waiting trade-execution jobs with data
for id in $(redcli LRANGE "bull:trade-execution:wait" 0 -1); do
  echo "=== Job: $id ==="
  redcli HGET "bull:trade-execution:$id" "data" | python3 -m json.tool
done

# Count pending jobs
redcli LLEN "bull:trade-execution:wait"
redcli LLEN "bull:notification:wait"
redcli LLEN "bull:trade-monitor:wait"
redcli LLEN "bull:trade-reconciliation:wait"
redcli LLEN "bull:ip-sync:wait"

# Flush Redis (dev only)
docker exec stocks-executor-redis redis-cli FLUSHDB
```
