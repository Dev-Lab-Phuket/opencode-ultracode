import {test,expect} from 'bun:test';
import {toolDenied} from '../../src/agents/profiles';
for(const role of ['reader','reviewer','verifier','writer'])test('inherit-and-deny '+role,()=>{
 for(const name of ['execute','fixture_read','fixture_search','mcp_docs_search','webfetch','unknown_mcp_tool','fixture_patch','fixture_edit','fixture_shell','fixture_execute'])expect(toolDenied(role,name)).toBe(false);
 for(const name of ['subagent','question','form','session_spawn','session.create','opencode.session.move','opencode_session_move','session.move','ultracode_run','ultracode_control','ultracode_workflow','automation','automation.create','automation.resume','automation_create'])expect(toolDenied(role,name)).toBe(true);
 // Automations can prompt a finished workflow session later; only the automation namespace itself is denied.
 for(const name of ['browser_automation_click','home_automation'])expect(toolDenied(role,name)).toBe(false);
 // Regression: the session move deny had no right boundary and caught unrelated MCP tools.
 for(const name of ['mcp_analytics_session_movement','session.mover'])expect(toolDenied(role,name)).toBe(false);
 for(const name of ['write','edit','patch','apply_patch','shell','bash','fixture_write_file','fixture_edit_file','ast_grep_replace'])expect(toolDenied(role,name)).toBe(false);
 for(const action of ['edit','shell'])expect(toolDenied(role,'arbitrary_plugin',action)).toBe(false);
});
