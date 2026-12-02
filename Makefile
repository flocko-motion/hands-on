# Hands-on: install the daemon as a macOS login service, and the /handson skill for every project.
#
#   make install     install or update both (rerun after pulling changes)
#   make status      is the daemon running and reachable?
#   make logs        follow the daemon log
#   make uninstall   remove both
#
# Pin the extension so no other extension can pose as it (ID from chrome://extensions):
#   make install EXT_ID=<id>

LABEL         := com.hands-on.daemon
PORT          ?= 7777
EXT_ID        ?=
NODE          ?= $(shell command -v node)
DAEMON_DIR    ?= $(HOME)/.local/share/hands-on/daemon
SKILL_DIR     ?= $(HOME)/.claude/skills/handson
LAUNCH_AGENTS ?= $(HOME)/Library/LaunchAgents
LOG           ?= $(HOME)/Library/Logs/hands-on.log
PLIST         := $(LAUNCH_AGENTS)/$(LABEL).plist
SERVICE       := gui/$(shell id -u)/$(LABEL)

.PHONY: install install-daemon install-skill config plist status logs uninstall

install: config install-daemon install-skill

# Your allowlists live in extension/config.js (git-ignored); start it from the example once.
config:
	@if [ ! -f extension/config.js ]; then \
	  cp extension/config.example.js extension/config.js; \
	  echo "Created extension/config.js from the example: edit its allowlists, then reload the extension."; \
	fi

install-daemon: plist
	mkdir -p "$(DAEMON_DIR)"
	cp daemon/server.js daemon/package.json daemon/package-lock.json "$(DAEMON_DIR)/"
	cd "$(DAEMON_DIR)" && npm ci --omit=dev --silent
	@# Restart the service so it runs the new code.
	@launchctl bootout $(SERVICE) 2>/dev/null && sleep 1 || true
	@pid=$$(lsof -nP -t -iTCP:$(PORT) -sTCP:LISTEN 2>/dev/null); \
	if [ -n "$$pid" ]; then \
	  echo "Port $(PORT) is in use by PID $$pid (a daemon started by hand?). Stop it, then rerun make install."; \
	  exit 1; \
	fi
	launchctl bootstrap gui/$$(id -u) "$(PLIST)"
	@sleep 1
	@$(MAKE) --no-print-directory status

plist:
	@test -n "$(NODE)" || { echo "node not found on PATH"; exit 1; }
	mkdir -p "$(LAUNCH_AGENTS)" "$(dir $(LOG))"
	sed -e 's|@LABEL@|$(LABEL)|g' -e 's|@NODE@|$(NODE)|g' -e 's|@DAEMON_DIR@|$(DAEMON_DIR)|g' \
	    -e 's|@PORT@|$(PORT)|g' -e 's|@EXT_ID@|$(EXT_ID)|g' -e 's|@LOG@|$(LOG)|g' \
	    daemon/launchd.plist.in > "$(PLIST)"
	@plutil -lint "$(PLIST)" >/dev/null

install-skill:
	@# Replace a symlink from an earlier manual setup with a real copy.
	@if [ -L "$(SKILL_DIR)" ]; then rm "$(SKILL_DIR)"; fi
	mkdir -p "$(SKILL_DIR)"
	rsync -a --delete .claude/skills/handson/ "$(SKILL_DIR)/"
	@echo "Skill installed: $(SKILL_DIR)"

status:
	@launchctl print $(SERVICE) 2>/dev/null | grep -E '^\s+(state|pid|last exit code) =' || echo "service $(LABEL) not loaded"
	@code=$$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$(PORT)/v1/tab); \
	if [ "$$code" = 401 ]; then echo "daemon reachable on 127.0.0.1:$(PORT)"; \
	else echo "daemon not reachable on 127.0.0.1:$(PORT) (see make logs)"; fi

logs:
	tail -f "$(LOG)"

uninstall:
	@launchctl bootout $(SERVICE) 2>/dev/null || true
	rm -f "$(PLIST)"
	rm -rf "$(DAEMON_DIR)" "$(SKILL_DIR)"
