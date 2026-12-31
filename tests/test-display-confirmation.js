// Unit tests only: native WM and modal group are in-process signal fakes.
import {watchDisplayConfirmation} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/displays/confirmation.js';
class Signals {
    constructor(){this.callbacks=new Map();this.id=0;}
    connect(name,fn){this.callbacks.set(++this.id,{name,fn});return this.id;}
    disconnect(id){this.callbacks.delete(id);}
    emit(name){for(const c of [...this.callbacks.values()])if(c.name===name)c.fn();}
}
export function run({assertEqual}) {
    return [
        ['unit: postcheck failure reverts and closes only its own native display dialog',()=>{
            const wm=new Signals();let rejected=0;const children=[];
            const watch=watchDisplayConfirmation(wm,{get_children:()=>children});
            const dialog=new Signals();dialog._wm=wm;dialog._onFailure=()=>rejected++;
            children.push(dialog);wm.emit('confirm-display-change');watch.reject();watch.stop();watch.stop();
            assertEqual(rejected,1);assertEqual(wm.callbacks.size,0);assertEqual(dialog.callbacks.size,0);
        }],
        ['unit: a previous closing dialog is not mistaken for the newly created native confirmation',()=>{
            const wm=new Signals();let oldRejected=0,newRejected=0;
            const old=new Signals();old._wm=wm;old._onFailure=()=>oldRejected++;
            const children=[old];const watch=watchDisplayConfirmation(wm,{get_children:()=>children});
            const current=new Signals();current._wm=wm;current._onFailure=()=>newRejected++;
            children.push(current);wm.emit('confirm-display-change');watch.reject();watch.stop();
            assertEqual(oldRejected,0);assertEqual(newRejected,1);
        }],
        ['unit: accepted/closed or superseded confirmation is never reverted by an older request',()=>{
            for(const phase of ['closed','superseded','absent']){
                const wm=new Signals();let rejected=0;const children=[];
                const watch=watchDisplayConfirmation(wm,{get_children:()=>children});
                const dialog=new Signals();dialog._wm=wm;dialog._onFailure=()=>rejected++;
                if(phase!=='absent'){children.push(dialog);wm.emit('confirm-display-change');}
                if(phase==='closed')dialog.emit('closed');
                if(phase==='superseded')wm.emit('confirm-display-change');
                watch.reject();watch.stop();assertEqual(rejected,0);
            }
        }],
    ];
}
