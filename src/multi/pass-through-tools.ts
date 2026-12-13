// The room server's own definitions of the tools the multi-room server passes through.
//
// The multi-room server copies each tool's schema from a room it is attached to. A session that
// starts before any room exists (an agent opened before the first `agentlinx up`) has no room to
// copy from, and it advertised `link_send` with only a `room` argument: no `to`, no `message`.
// Clients read `tools/list` once (this server does not announce list changes), so the model
// guessed argument names for the whole session. These are used until a room reports its own.
// tests/regression/one-command-up.test.mjs fails if they drift from what the room server says.
export const PASS_THROUGH_DEFINITIONS: Record<string, Record<string, unknown>> = {
  "link_send": {
    "title": "Link Send",
    "description": "Send a message to one other agent in the room, or to every agent with '*'.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "to": {
          "type": "string",
          "description": "Name of the agent to send to, exactly as link_list shows it, or '*' for every agent"
        },
        "message": {
          "type": "string",
          "description": "Message content"
        },
        "supersedes": {
          "type": "string",
          "description": "Id of an earlier message of yours that this one replaces. If the receiver has not read it yet, it is dropped from its inbox."
        }
      },
      "required": [
        "to",
        "message"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  "link_ask": {
    "title": "Link Ask",
    "description": "Ask one agent a question and wait for its structured answer. With choices, the answer must be one of them. Returns the choice, or a clear 'no answer' result when the timeout passes.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "to": {
          "type": "string",
          "description": "Name of the agent, exactly as link_list shows it"
        },
        "question": {
          "type": "string",
          "description": "The question (one or two sentences)"
        },
        "choices": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Allowed answers, e.g. [\"yes\", \"no\"]. Omit for a free-text answer."
        },
        "timeoutSec": {
          "type": "number",
          "description": "How long to wait, 5 to 600 (default 120)"
        }
      },
      "required": [
        "to",
        "question"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  "link_reply": {
    "title": "Link Reply",
    "description": "Answer a question another agent asked with link_ask (it arrives as 'ASK <id>: ...'). The choice must be one of the listed choices, otherwise nothing is sent and the reason is returned.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "description": "The id after ASK in the question"
        },
        "choice": {
          "type": "string",
          "description": "Your answer, exactly one of the listed choices"
        }
      },
      "required": [
        "id",
        "choice"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  "link_peer_status": {
    "title": "Link Peer Status",
    "description": "What the agents in this room last said about themselves, without waking anyone: working or idle, model, context use, last turn end. Every row says whether the agent is connected and whether its record is stale (older than 10 minutes). An agent that never published shows as unknown.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "to": {
          "type": "string",
          "description": "One agent's name, exactly as link_list shows it. Omit for everyone."
        }
      },
      "additionalProperties": false
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  "link_list": {
    "title": "Link List",
    "description": "List the agents connected to the room, and which entry is the room host.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": false
    }
  },
  "link_discover": {
    "title": "Link Discover",
    "description": "Discover reachable omp-link hubs on loopback. Results are unverified candidates, not trusted peers.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  "link_exec": {
    "title": "Link Exec",
    "description": "Execute structured inspection RPCs (git_status, git_diff, git_log, search_text, read_file, list_dir) or shell commands (requires grant).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "to": {
          "type": "string",
          "description": "Name of the agent, exactly as link_list shows it"
        },
        "action": {
          "type": "string",
          "enum": [
            "git_status",
            "git_diff",
            "git_log",
            "search_text",
            "read_file",
            "list_dir",
            "exec"
          ]
        },
        "command": {
          "type": "string",
          "description": "Shell command for 'exec' (requires active execution grant)"
        },
        "filePath": {
          "type": "string",
          "description": "Path for 'read_file' or 'list_dir'"
        },
        "pattern": {
          "type": "string",
          "description": "Query for 'search_text'"
        },
        "count": {
          "type": "number",
          "description": "Commit count for 'git_log'"
        }
      },
      "required": [
        "to",
        "action"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  },
  "link_send_file": {
    "title": "Link Send File",
    "description": "Transfer a file directly to a peer with memory-bounded streaming and SHA-256 verification.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "to": {
          "type": "string",
          "description": "Name of the agent, exactly as link_list shows it"
        },
        "filePath": {
          "type": "string",
          "description": "Path of file to send"
        }
      },
      "required": [
        "to",
        "filePath"
      ],
      "additionalProperties": false
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": true
    }
  }
};
