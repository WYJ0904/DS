# Token usage fixtures

Only aggregate counters and modality are retained for the offline meter regression tests. No prompts, response text, request identifiers or credentials are included.

```json
{
  "deepseek": {
    "prompt_tokens": 39,
    "completion_tokens": 23,
    "total_tokens": 62,
    "prompt_tokens_details": {
      "cached_tokens": 0
    },
    "completion_tokens_details": {
      "reasoning_tokens": 19
    },
    "prompt_cache_hit_tokens": 0,
    "prompt_cache_miss_tokens": 39
  },
  "openai": {
    "input_tokens": 19,
    "input_tokens_details": {
      "cached_tokens": 0,
      "cache_write_tokens": 0,
      "cache_write_tokens_details": {
        "ttl_30m_tokens": 0,
        "ttl_12h_tokens": 0
      }
    },
    "output_tokens": 7,
    "output_tokens_details": {
      "reasoning_tokens": 0
    },
    "total_tokens": 26
  },
  "google": {
    "promptTokenCount": 10,
    "candidatesTokenCount": 3,
    "totalTokenCount": 151,
    "promptTokensDetails": [
      {
        "modality": "TEXT",
        "tokenCount": 10
      }
    ],
    "thoughtsTokenCount": 138
  }
}
```
