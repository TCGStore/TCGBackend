# Read from ../.env when that file exists. JWT_SECRET must match users-service.
JWT_SECRET ?= $(shell grep -s '^JWT_SECRET=' ../.env | cut -d= -f2-)
GEMINI_API_KEY ?= $(shell grep -s '^GEMINI_API_KEY=' ../.env | cut -d= -f2-)
GEMINI_MODEL ?= $(shell grep -s '^GEMINI_MODEL=' ../.env | cut -d= -f2-)
GEMINI_THINKING ?= $(shell grep -s '^GEMINI_THINKING=' ../.env | cut -d= -f2-)
export JWT_SECRET GEMINI_API_KEY GEMINI_MODEL GEMINI_THINKING

.PHONY: install run test

install:
	npm install

run:
	npm run dev

test:
	npm test
