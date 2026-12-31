// Unit tests only: plain tuples and in-process monitor-manager fakes, no display changes.
import {planDisplays, recoveryPlan, matchesPlan, controlsState} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/displays/controls.js';
import {captureExtend} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/displays/layout.js';
import {displayFixture} from './test-display-layout.js';

export function threeDisplays() {
    const s = displayFixture();
    const spec = ['DP-1', 'RTK', 'Panel', 'third'];
    const m = (id, w, h, hz, current = false) => [id, w, h, hz, 1, [1, 4 / 3],
        {'is-current': current, 'is-preferred': current}];
    s[1].push([spec, [m('1200-60', 1920, 1200, 60, true), m('1080-60', 1920, 1080, 60)], {}]);
    s[2][0][0] = 3840; s[2][1][0] = 1920;
    s[2].push([0, 0, 1, 0, false, [spec], {}]);
    return s;
}
export function run({assert, assertEqual}) {
    const equal = (a,b) => assertEqual(JSON.stringify(a), JSON.stringify(b));
    const rejects = fn => { let e; try { fn(); } catch (error) { e = error; } assert(e instanceof Error); };
    return [
        ['unit: toggles select exact outputs and never allow zero enabled displays', () => {
            const s = threeDisplays(); const saved = captureExtend(s);
            const p = planDisplays({connector: 'HDMI-1', enabled: false}, s, saved);
            equal(p.logicals.flatMap(l => l[5].map(m => m[0])).sort(), ['DP-1', 'eDP-1']);
            s[2] = [s[2][0]];
            rejects(() => planDisplays({connector:'eDP-1',enabled:false},s,saved));
            rejects(() => planDisplays({connector:'missing',enabled:true},s,saved));
            rejects(() => planDisplays({connector:'eDP-1',enabled:'false'},s,saved));
            assertEqual(planDisplays({connector:'eDP-1',enabled:true},s,saved), null);
        }],
        ['unit: Mirror applies only to enabled outputs; a toggle preserves Mirror until one remains', () => {
            const s = threeDisplays(); const saved = captureExtend(s);
            s[2] = s[2].slice(0,2);
            const p = planDisplays('mirror', s, saved);
            equal(p.logicals[0][5].map(m=>m[0]).sort(), ['HDMI-1','eDP-1']);
            s[2] = [[0,0,4/3,0,true,[s[1][1][0],s[1][0][0]],{}]];
            const added = planDisplays({connector:'DP-1',enabled:true}, s, saved);
            assertEqual(added.logicals.length,1); assertEqual(added.logicals[0][5].length,3);
            const removed = planDisplays({connector:'HDMI-1',enabled:false},s,saved);
            assertEqual(removed.logicals.length,1); assertEqual(removed.logicals[0][5].length,1);
        }],
        ['unit: disabling the primary picks a surviving primary, enabling preserves current primary', () => {
            const s=threeDisplays(); const saved=captureExtend(s);
            const p=planDisplays({connector:'eDP-1',enabled:false},s,saved);
            assertEqual(p.logicals.filter(l=>l[4]).length,1);
            assert(!p.logicals.flatMap(l=>l[5]).some(m=>m[0]==='eDP-1'));
            s[2]=[s[2][1]]; s[2][0][4]=true; s[2][0][0]=0;
            const q=planDisplays({connector:'eDP-1',enabled:true},s,saved);
            assertEqual(q.logicals.find(l=>l[4])[5][0][0],'HDMI-1');
        }],
        ['unit: removing a middle monitor compacts the gap, never overlaps or drops remaining outputs', () => {
            const s=threeDisplays();
            const p=planDisplays({connector:'HDMI-1',enabled:false},s,captureExtend(s));
            const rects=p.logicals.map(l=>({x:l[0],w:l[5][0][0]==='DP-1'?1920:1920})).sort((a,b)=>a.x-b.x);
            equal(rects.map(r=>r.x),[0,1920]);
        }],
        ['unit: vertical positions and scales survive disabling and re-enabling a display', () => {
            const s=displayFixture(); s[2][0][0]=240; s[2][0][1]=1080;
            const saved=captureExtend(s);
            s[2]=[[0,0,1,0,true,[s[1][0][0]],{}]];
            const p=planDisplays({connector:'eDP-1',enabled:true},s,saved);
            equal(p.logicals.map(l=>l.slice(0,2)),[[240,1080],[0,0]]);
            assertEqual(p.logicals[0][2],4/3);
        }],
        ['unit: disabled outputs never constrain selected global scales or require a usable mode', () => {
            const s=displayFixture();s[3]['global-scale-required']=true;
            s[1][0][1][0][5]=[1.5];
            const p=planDisplays({connector:'HDMI-1',enabled:false},s,captureExtend(s));
            assertEqual(p.logicals.length,1);assertEqual(p.logicals[0][2],4/3);
            s[1][0][1]=[];s[2]=[s[2][0]];
            assertEqual(planDisplays('extend',s).logicals.length,1);
        }],
        ['unit: Mirror subset preserves the saved primary scale and uses the actual current primary', () => {
            const s=threeDisplays();const saved=captureExtend(s);
            s[2]=[[0,0,1,0,true,[s[1][0][0]],{}]];
            const p=planDisplays({connector:'eDP-1',enabled:true},s,saved);
            assertEqual(p.logicals.find(l=>l[4])[5][0][0],'HDMI-1');
            const mirror=planDisplays('mirror',[s[0],s[1],p.logicals.map(l=>[...l.slice(0,5),l[5].map(e=>s[1].find(m=>m[0][0]===e[0])[0]),{}]),s[3]],saved);
            assertEqual(mirror.logicals[0][5][0][0],'HDMI-1');assertEqual(mirror.logicals[0][2],1);
        }],
        ['unit: invalid or disconnected saved profile never applies foreign output identities', () => {
            const s=threeDisplays();const saved=captureExtend(s);saved.identities='foreign';
            const p=planDisplays({connector:'HDMI-1',enabled:false},s,saved);
            assertEqual(p.logicals.length,2);assertEqual(p.logicals.filter(l=>l[4]).length,1);
        }],
        ['unit: activating a disabled monitor respects current vertical placement when no full profile exists', () => {
            const s=threeDisplays();s[2]=s[2].slice(0,2);
            s[2][0][0]=240;s[2][0][1]=1080;s[2][1][0]=0;s[2][1][1]=0;
            const p=planDisplays('extend',s);
            assertEqual(p.logicals.length,2);
            const internal=p.logicals.find(l=>l[5][0][0]==='eDP-1');
            const external=p.logicals.find(l=>l[5][0][0]==='HDMI-1');
            assertEqual(internal[0]-external[0],240);assertEqual(internal[1]-external[1],1080);
        }],
        ['unit: single output cannot Mirror and unsupported action cannot change hardware', () => {
            const s=displayFixture(); s[2]=[s[2][0]];
            rejects(()=>planDisplays('mirror',s)); rejects(()=>planDisplays('external',s));
            rejects(()=>planDisplays(null,s));
        }],
        ['unit: three-screen Mirror uses advertised fixed near-60 Hz timings on all outputs, never drops left display', () => {
            const s=threeDisplays();
            s[1][0][1].unshift(['1080-100',1920,1080,100,1,[1,4/3],{'is-current':true}]);
            s[1][1][1].push(['1080-59.96',1920,1080,59.96,1,[1,4/3],{}]);
            const p=planDisplays('mirror',s,captureExtend(s));
            equal(p.logicals[0][5].map(m=>m[0]).sort(),['DP-1','HDMI-1','eDP-1']);
            equal(p.logicals[0][5].map(m=>m[1]),['1080-60','1080-60','1080-60']);
        }],
        ['unit: Mirror prefers an available all-output fixed 60 Hz resolution over a higher resolution requiring 240 Hz', () => {
            const s=displayFixture();
            s[1][0][1].push(['native-240-external',2560,1600,240,1,[1,4/3],{}]);
            const p=planDisplays('mirror',s,captureExtend(s));
            assertEqual(p.logicals[0][5][0][1],'1080-60');
        }],
        ['unit: unsafe interlaced/variable timings do not win over advertised fixed Mirror modes', () => {
            const s=displayFixture();
            s[1][1][1][2][6]['is-interlaced']=true;
            s[1][1][1].push(['1080-fixed',1920,1080,59.94,1,[1,4/3],{}]);
            s[1][0][1].unshift(['1080-vrr',1920,1080,60,1,[1,4/3],{'refresh-rate-mode':'variable'}]);
            const p=planDisplays('mirror',s,captureExtend(s));
            equal(p.logicals[0][5].map(m=>m[1]),['1080-fixed','1080-60']);
        }],
        ['unit: Mirror of a subset keeps the actual primary first and does not enable leased outputs', () => {
            const s=threeDisplays();s[2]=s[2].slice(1);s[2][0][4]=true;
            const lease=['VR-1','V','P','L'];s[1].push([lease,[],{'is-for-lease':true}]);
            const p=planDisplays('mirror',s,captureExtend(threeDisplays()));
            assertEqual(p.logicals[0][5][0][0],'HDMI-1');
            equal(p.logicals[0][5].map(m=>m[0]).sort(),['DP-1','HDMI-1']);
            equal(p.properties['monitors-for-lease'],[lease]);
        }],
        ['unit: vertical rotated and physical layouts preserve connected geometry across toggles', () => {
            for(const physical of [false,true]) {
                const s=threeDisplays();s[3]['layout-mode']=physical?2:1;
                s[2][0][0]=0;s[2][0][1]=2280;
                s[2][1][0]=0;s[2][1][1]=1200;
                s[2][2][0]=0;s[2][2][1]=0;
                const p=planDisplays({connector:'HDMI-1',enabled:false},s,captureExtend(s));
                assertEqual(p.logicals.length,2);
                assertEqual(p.logicals.every(l=>l[0]===0),true);
            }
        }],
        ['unit: arbitrary output counts and enabled subsets produce one primary and connected non-overlapping layouts', () => {
            for(let count=2;count<=6;count++) {
                const s=threeDisplays();
                for(let i=3;i<count;i++) {
                    const spec=[`DP-${i}`, 'V','P',`${i}`];
                    s[1].push([spec,[['1080',1920,1080,60,1,[1,4/3],{'is-current':true,'is-preferred':true}]],{}]);
                    s[2].push([i*1920,0,1,0,false,[spec],{}]);
                }
                if(count===2){s[1].pop();s[2].pop();}
                const saved=captureExtend(s);
                for(const monitor of s[1]) {
                    const p=planDisplays({connector:monitor[0][0],enabled:false},s,saved);
                    const actual=p.logicals.flatMap(l=>l[5].map(m=>m[0]));
                    assertEqual(actual.length,count-1);assert(!actual.includes(monitor[0][0]));
                    assertEqual(p.logicals.filter(l=>l[4]).length,1);
                    assert(p.logicals.every(l=>l[0]>=0&&l[1]>=0));
                    const rects=p.logicals.map(l=>{
                        const mode=s[1].find(m=>m[0][0]===l[5][0][0])[1].find(m=>m[0]===l[5][0][1]);
                        return {x:l[0],y:l[1],w:Math.round(mode[1]/l[2]),h:Math.round(mode[2]/l[2])};
                    });
                    for(let i=0;i<rects.length;i++)for(let j=i+1;j<rects.length;j++){
                        const a=rects[i],b=rects[j];
                        assert(!(a.x<b.x+b.w&&a.x+a.w>b.x&&a.y<b.y+b.h&&a.y+a.h>b.y));
                    }
                }
            }
        }],
        ['unit: emergency recovery only activates a usable builtin with zero active outputs and no externals', () => {
            const s=displayFixture(); assertEqual(recoveryPlan(s),null);
            s[1]=[s[1][1]]; s[2]=[];
            const p=recoveryPlan(s); assertEqual(p.logicals[0][5][0][0],'eDP-1');
            assertEqual(p.logicals[0][4],true);
            s[2]=[[0,0,1,0,true,[s[1][0][0]],{}]]; assertEqual(recoveryPlan(s),null);
            s[2]=[]; s[1][0][1]=[]; assertEqual(recoveryPlan(s),null);
            s[1]=[]; assertEqual(recoveryPlan(s),null);
        }],
        ['unit: postcheck requires every requested output and correct group/scale/mode/primary, not last click', () => {
            const s=displayFixture(); const p=planDisplays('extend',s,captureExtend(s));
            assert(matchesPlan(s,p));
            for (const edit of [t=>t[2].pop(),t=>{t[2][0][2]=2;},t=>{t[2][0][4]=false;},
                t=>{t[1][1][1][0][6]['is-current']=false;},t=>{t[2][0][0]++;}]) {
                const t=JSON.parse(JSON.stringify(s));edit(t);assert(!matchesPlan(t,p));
            }
        }],
        ['unit: genuinely mixed topology is Custom Layout rather than a stale native preset', () => {
            const physical=c=>({get_connector:()=>c,get_display_name:()=>c,is_builtin:()=>false,
                is_active:()=>true,is_primary:()=>c==='A'});
            const outputs=['A','B','C'].map(physical);
            const manager={get_monitors:()=>outputs,get_logical_monitors:()=>[
                {get_monitors:()=>outputs.slice(0,2)},{get_monitors:()=>outputs.slice(2)}]};
            const state=controlsState(manager,{modes:[{id:'mirror'},{id:'extend'}],
                current:{id:'extend'},available:true});
            assertEqual(state.current,null);
        }],
        ['unit: controls list every connected output with connector identity and last-screen guard', () => {
            const physical=(connector,active,builtin=false)=>({get_connector:()=>connector,
                get_display_name:()=>builtin?'Built-in display':'Same name',is_builtin:()=>builtin,
                is_active:()=>active,is_primary:()=>connector==='HDMI-1'});
            const outputs=[physical('eDP-1',false,true),physical('HDMI-1',true),physical('DP-1',false)];
            const manager={get_monitors:()=>outputs,get_logical_monitors:()=>[{get_monitors:()=>[outputs[1]]}]};
            const state=controlsState(manager,{modes:[{id:'mirror'},{id:'extend'},{id:'builtin'}],available:true,current:null});
            equal(state.modes.map(m=>m.id),['mirror','extend']); assertEqual(state.current.id,'single');
            assertEqual(state.displays.length,3);
            assertEqual(state.displays.find(d=>d.connector==='HDMI-1').sensitive,false);
            assertEqual(state.displays.find(d=>d.connector==='eDP-1').sensitive,true);
            assertEqual(state.displays.find(d=>d.connector==='HDMI-1').primary,true);
        }],
    ];
}
