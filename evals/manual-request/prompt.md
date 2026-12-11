---
name: manual-request
description: The user asks in plain words to save where they are before clearing; the skill should trigger and write the handoff.
tags: [core, trigger]
max_turns: 8
allowed_tools: [Read, Write, Edit, Glob, Grep, Skill]
---

Before I clear this session, save where we are so a fresh session can continue. Context: we are migrating the blog from Jekyll to Astro. Done: all 42 posts converted and building locally (verified with `npm run build`). Not done: the RSS feed still points to the old /feed.xml path, and image captions lost their styling. We decided not to keep the old URL structure; redirects go in `public/_redirects`.
