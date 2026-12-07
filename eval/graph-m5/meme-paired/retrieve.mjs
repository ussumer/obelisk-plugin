// Run by the installed read-only query worker. Input contains only question text.
export default function retrieve(api, [encoded]) {
  const stop = new Set("a an the this that who what whats which where when why how do does did i we our my is are was were be been in on of as for to and or with me you your tell know everything it have has had shared".split(" "));
  const words = text => [...new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(w => !stop.has(w)))];
  const sql = api.graph?.graphSql;
  const nodes = sql ? sql("SELECT id,subject AS label,topic FROM claim_version UNION ALL SELECT id,name AS label,'' AS topic FROM entity") : [];
  return JSON.parse(encoded).map(question => {
    const terms = words(question), termset = new Set(terms);
    const hits = terms.length ? api.fts(terms.map(t=>'"'+t+'"').join(' OR '),{limit:32}) : [];
    const raw = new Map();
    function add(ref,via) {
      if (!ref || raw.has(ref)) return;
      const row=JSON.parse(api.resolve(ref).toString('utf8'));
      if (typeof row.payload?.text==='string') raw.set(ref,{ref,via,time:row.timestamp,role:row.payload.role,text:row.payload.text});
    }
    let matched=0, edges=0;
    if (sql && api.graphStatus?.status==='ready') {
      const ranked=nodes.map(n=>({id:n.id,score:2*words(n.label).filter(w=>termset.has(w)).length+words(n.topic).filter(w=>termset.has(w)).length})).filter(n=>n.score>0).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,5);
      let frontier=ranked.map(n=>n.id);matched=frontier.length;
      const visited=new Set(frontier);
      function cite(id) {
        for(const r of sql('SELECT stable_ref FROM support WHERE owner=? ORDER BY stable_ref LIMIT 4',id)) add(r.stable_ref,'graph');
        for(const r of sql('SELECT stable_ref FROM mention WHERE entity=? ORDER BY stable_ref LIMIT 4',id)) add(r.stable_ref,'graph');
      }
      for(const id of frontier) cite(id);
      for(let hop=0;hop<2 && frontier.length;hop++){
        const next=[];
        for(const id of frontier){
          for(const e of sql("SELECT id,from_id,to_id FROM graph_relation WHERE from_id=? OR to_id=? ORDER BY CASE WHEN type='same_topic' THEN 1 ELSE 0 END,id LIMIT 4",id,id)){
            if(edges>=18)break;
            edges++;cite(e.id);
            const dest=e.from_id===id?e.to_id:e.from_id;
            if(!visited.has(dest)){visited.add(dest);next.push(dest);cite(dest);}
          }
        }
        frontier=next;
      }
    }
    for(const h of hits)add(h.stable_ref,'fts');
    for(const h of hits.slice(0,12))for(const r of api.sessionWindow(h.stable_ref,1,1))add(r.stable_ref,'window');
    return {question,matched,edges,status:api.graphStatus??null,candidates:[...raw.values()]};
  });
}
