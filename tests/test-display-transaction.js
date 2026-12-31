// Unit tests only: no system bus, hardware, timers or native dialogs are used.
import {DisplaySwitcher} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/displays/switcher.js';
import {threeDisplays} from './test-display-controls.js';

function fixture() {
    let state=threeDisplays(); let saved=''; const calls=[];
    const tokens=[];
    const transport={createCancellable() { const t={cancelled:false,cancel(){this.cancelled=true;}};tokens.push(t);return t; },
        async read() {calls.push('read');return state;},
        async settle() {calls.push('settle');},
        async canRecover() {calls.push('guard');return true;},
        async apply(serial,method,plan) {
            calls.push(method);
            if (method===0) return;
            state=JSON.parse(JSON.stringify(state));
            state[2]=plan.logicals.map(l=>[...l.slice(0,5),l[5].map(([c])=>state[1].find(m=>m[0][0]===c)[0]),{}]);
            state[1].forEach(m=>m[1].forEach(mode=>{mode[6]['is-current']=plan.logicals.some(l=>l[5].some(e=>e[0]===m[0][0]&&e[1]===mode[0]));}));
        },
        watchConfirmation() {calls.push('watch');return {reject(){calls.push('revert');},stop(){calls.push('unwatch');}};},
    };
    const settings={get_string:()=>saved,set_string(k,v){saved=v;return true;}};
    const switcher=new DisplaySwitcher(settings,transport);
    return {switcher,transport,calls,tokens,settings,get state(){return state;},set state(v){state=v;}};
}
export function run({assert,assertEqual}) {
    const reject=async fn=>{let e;try{await fn();}catch(error){e=error;}assert(e instanceof Error);return e;};
    return [
        ['unit: change verifies fresh selection, requests native confirmation, then checks applied output set',async()=>{
            const f=fixture();await f.switcher.change({connector:'DP-1',enabled:false});
            assertEqual(f.calls.join(','),'read,0,watch,2,read,unwatch');
            assertEqual(f.state[2].length,2);
        }],
        ['unit: incomplete apply rejects native confirmation and reports missing output, never accepts partial success',async()=>{
            const f=fixture();const apply=f.transport.apply;
            f.transport.apply=async(...args)=>{await apply(...args);if(args[1]===2)f.state[2][0][5].pop();};
            await reject(()=>f.switcher.change('mirror'));
            assert(f.calls.includes('revert'));assertEqual(f.calls.at(-1),'unwatch');
        }],
        ['unit: failed post-read also rejects confirmation; failure before apply never starts confirmation',async()=>{
            const f=fixture();let reads=0;
            f.transport.read=async()=>{if(reads++)throw Error('read failed');return f.state;};
            await reject(()=>f.switcher.change('mirror'));assert(f.calls.includes('revert'));
            const g=fixture();g.transport.apply=async()=>{throw Error('verify failed');};
            await reject(()=>g.switcher.change('mirror'));assert(!g.calls.includes('watch'));
        }],
        ['unit: no-op toggle and last-output guard do not call ApplyMonitorsConfig',async()=>{
            const f=fixture();await f.switcher.change({connector:'DP-1',enabled:true});
            assertEqual(f.calls.join(','),'read');
            f.state[2]=[f.state[2][0]];await reject(()=>f.switcher.change({connector:'eDP-1',enabled:false}));
            assert(!f.calls.some(c=>typeof c==='number'));
        }],
        ['unit: hotplug cancellation before apply cannot submit stale layout; after apply keeps native rollback active',async()=>{
            const f=fixture();const apply=f.transport.apply;
            f.transport.apply=async(...args)=>{await apply(...args);f.switcher.cancel();};
            await f.switcher.change('mirror');assert(!f.calls.includes(2));
            const g=fixture();const a=g.transport.apply;
            g.transport.apply=async(...args)=>{await a(...args);if(args[1]===2)g.switcher.cancel();};
            await g.switcher.change('mirror');assert(g.calls.includes('revert'));assert(g.tokens[0].cancelled);
        }],
        ['unit: last external unplug waits for Mutter and recovers only the builtin with verify plus temporary apply',async()=>{
            const f=fixture();f.state[1]=f.state[1].filter(m=>m[2]['is-builtin']);f.state[2]=[];
            await f.switcher.reconcile();
            assertEqual(f.calls.join(','),'settle,read,guard,0,1,read');
            assertEqual(f.state[2][0][5][0][0],'eDP-1');
            assert(!f.calls.includes('watch'));
        }],
        ['unit: external still connected, active builtin, lid closed/sleep/locked and cancelled recovery never apply',async()=>{
            const f=fixture();await f.switcher.reconcile();assert(!f.calls.includes('guard'));
            const g=fixture();g.state[1]=g.state[1].filter(m=>m[2]['is-builtin']);g.state[2]=[];
            g.transport.canRecover=async()=>false;await g.switcher.reconcile();assert(!g.calls.includes(0));
            const h=fixture();h.transport.settle=async()=>h.switcher.cancel();await h.switcher.reconcile();
            assertEqual(h.calls.length,0);
        }],
        ['unit: failed recovery is reported once per unchanged topology and never repeats in a signal loop',async()=>{
            const f=fixture();f.state[1]=f.state[1].filter(m=>m[2]['is-builtin']);f.state[2]=[];
            f.transport.apply=async()=>{f.calls.push('failed');throw Error('hardware rejected');};
            await reject(()=>f.switcher.reconcile());await f.switcher.reconcile();
            assertEqual(f.calls.filter(c=>c==='failed').length,1);
            f.state[0]++;await reject(()=>f.switcher.reconcile());
            assertEqual(f.calls.filter(c=>c==='failed').length,2);
        }],
        ['unit: monitor disconnect during apply never triggers a stale rollback layout onto the new setup',async()=>{
            const f=fixture();const apply=f.transport.apply;
            f.transport.apply=async(...args)=>{
                await apply(...args);
                if(args[1]===2){f.state[1]=f.state[1].filter(m=>m[0][0]!=='DP-1');
                    f.state[2][0][5]=f.state[2][0][5].filter(s=>s[0]!=='DP-1');}
            };
            await reject(()=>f.switcher.change('mirror'));
            assertEqual(f.calls.filter(c=>typeof c==='number').join(','),'0,2');assert(f.calls.includes('revert'));
        }],
        ['unit: recovery postcheck failures are reported and a successful native hotplug clears the attempt guard',async()=>{
            const f=fixture();f.state[1]=f.state[1].filter(m=>m[2]['is-builtin']);f.state[2]=[];
            f.transport.apply=async(serial,method)=>{f.calls.push(method);};
            await reject(()=>f.switcher.reconcile());assert(f.calls.includes(1));
            const g=fixture();g.state[1]=g.state[1].filter(m=>m[2]['is-builtin']);g.state[2]=[];
            await g.switcher.reconcile();await g.switcher.reconcile();
            g.state[2]=[];await g.switcher.reconcile();
            assertEqual(g.calls.filter(c=>c===1).length,2);
        }],
        ['unit: recovery cancellation at each asynchronous boundary prevents later effects',async()=>{
            for(const stage of ['read','guard','verify','apply']) {
                const f=fixture();f.state[1]=f.state[1].filter(m=>m[2]['is-builtin']);f.state[2]=[];
                if(stage==='read')f.transport.read=async()=>{f.switcher.cancel();return f.state;};
                if(stage==='guard')f.transport.canRecover=async()=>{f.switcher.cancel();return true;};
                if(stage==='verify'||stage==='apply'){
                    const apply=f.transport.apply;
                    f.transport.apply=async(...args)=>{await apply(...args);if(args[1]===(stage==='verify'?0:1))f.switcher.cancel();};
                }
                await f.switcher.reconcile();
                if(stage!=='apply')assert(!f.calls.includes(1));
            }
        }],
        ['unit: cancellation during postcheck rejects its dialog without success or stale error',async()=>{
            const f=fixture();let reads=0;const read=f.transport.read;
            f.transport.read=async()=>{const value=await read();if(reads++)f.switcher.cancel();return value;};
            await f.switcher.change('mirror');assert(f.calls.includes('revert'));
        }],
        ['unit: explicit change supersedes a scheduled recovery and stale completion cannot overwrite state',async()=>{
            const f=fixture();let finish;
            f.transport.settle=()=>new Promise(resolve=>{finish=resolve;});
            const pending=f.switcher.reconcile();await f.switcher.change('mirror');finish();await pending;
            assertEqual(f.calls.filter(c=>c===2).length,1);assert(!f.calls.includes('guard'));
        }],
    ];
}
