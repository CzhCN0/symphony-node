.PHONY: help all setup build typecheck test coverage check smoke-linear smoke-codex smoke-ssh clean

NPM ?= npm

help:
	@echo "Targets: setup, build, typecheck, test, coverage, check, smoke-linear, smoke-codex, smoke-ssh, clean, all"

setup:
	$(NPM) install

build:
	$(NPM) run build

typecheck:
	$(NPM) run typecheck

test:
	$(NPM) test

coverage:
	$(NPM) run coverage

check:
	$(NPM) run check

smoke-linear:
	$(NPM) run smoke:linear

smoke-codex:
	$(NPM) run smoke:codex

smoke-ssh:
	$(NPM) run smoke:ssh

clean:
	rm -rf dist

all: check
