import {test,expect} from 'bun:test';
test('bundled Markdown authoring safety contract is present (content test, not Markdown lint)',async()=>{
 const text=await Bun.file(new URL('../../skills/ultracode/SKILL.md',import.meta.url)).text();
 for(const required of ['Launch substantial coordinated work automatically','no imports','ultracode_run','Never change the lead model','completion is a checkpoint'])expect(text).toContain(required);
 for(const required of ['model tiers only','All roles deny delegation','Native permissions are the only approval mechanism'])expect(text).toContain(required);
});
test('Claude authoring guide covers globals and bounded isolated patterns',async()=>{
 const text=await Bun.file(new URL('../../skills/ultracode/SKILL.md',import.meta.url)).text()+await Bun.file(new URL('../../skills/ultracode/references/patterns.md',import.meta.url)).text();
 for(const required of ['Pipeline by default','Barrier by argument','Bounded fix loops','No silent caps','Checkpoints','schema','Adversarial verification','Charters and anti-charters','disjoint','roadmap-plan'])expect(text).toContain(required);
});
test('lead guidance never advances dependent work through unstable milestones',async()=>{
 const files=['SKILL.md','references/roadmaps.md','references/patterns.md'];
 const texts=await Promise.all(files.map(file=>Bun.file(new URL('../../skills/ultracode/'+file,import.meta.url)).text()));
 const all=texts.join('\n');
 for(const forbidden of ['engineering failures never stop','Engineering failures never stop','unstable still unblocks','continue dependent milestones with known failures','dependencies have committed'])expect(all).not.toContain(forbidden);
 expect(texts[0]).toContain('do not advance dependent milestones');
 expect(texts[1]).toContain('every dependency and ancestor is verified');
 expect(texts[1]).toContain('never carry a regression introduced by this plan');
 expect(texts[2]).toContain('dependent milestones remain gated');
});
test('delegation filters project rules and role prompts refuse unsupported instructions without abandoning permitted work',async()=>{
 const skill=await Bun.file(new URL('../../skills/ultracode/SKILL.md',import.meta.url)).text();
 for(const required of ['or depend on user agents','subject to role/host policy','All roles deny delegation'])expect(skill).toContain(required);
 for(const required of ['Guard every nullable path','session directory'])expect(skill).toContain(required);
});
