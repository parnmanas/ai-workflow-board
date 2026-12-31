/**
 * The STEP reader (occt-import-js) glues JavaScript to WebAssembly with functions it builds from text at run time. The pages of
 * AWB do not allow that (`script-src` has no 'unsafe-eval'), and they should not start to for one library. So its two places get
 * functions that do the same without text: what each value is converted with is known there already.
 *
 * The version is pinned in package.json. With another one a place may read differently; then this throws and the build stops,
 * instead of a STEP file failing in the browser.
 */
const PLACES = [
  {
    // JavaScript calls C++ (`ReadStepFile`): convert the arguments, call, clean up, convert the answer.
    from: 'let[args,invokerFnBody]=createJsInvoker(argTypes,isClassMethodFunc,returns,isAsync);args.push(invokerFnBody);var invokerFn=newFunc(Function,args)(...closureArgs);',
    to: 'var invokerFn=function(...args){'
      + 'var destructors=needsDestructorStack?[]:null;var first=isClassMethodFunc?1:2;'
      + 'var wired=argTypes.slice(first).map((type,i)=>type["toWireType"](destructors,first+i===1?this:args[first+i-2]));'
      + 'var rv=cppInvokerFunc(cppTargetFunc,...wired);'
      + 'if(needsDestructorStack){runDestructors(destructors)}'
      + 'else{argTypes.slice(first).forEach((type,i)=>{if(type.destructorFunction!==null){type.destructorFunction(wired[i])}})}'
      + 'if(returns){return argTypes[0]["fromWireType"](rv)}'
      + '};',
  },
  {
    // C++ calls JavaScript: read the arguments out of its memory, call, hand the answer back.
    from: 'var invokerFunction=newFunc(Function,params)(...args);',
    to: 'var invokerFunction=(obj,func,destructorsRef,args)=>{'
      + 'var offset=0;var list=types.map(type=>{var value=type["readValueFromPointer"](args+offset);offset+=type.argPackAdvance;return value});'
      + 'var rv=kind===1?reflectConstruct(func,list):kind===0?func.call(obj,...list):func.call(...list);'
      + 'if(!retType.isVoid){return emval_returnValue(retType,destructorsRef,rv)}'
      + '};',
  },
];

export function withoutEval(source) {
  let out = source;
  for (const { from, to } of PLACES) {
    if (out.split(from).length !== 2) throw new Error('occt-import-js has changed: a place that builds functions from text was not found exactly once');
    out = out.replace(from, () => to);
  }
  if (/newFunc\(Function|new Function|\beval\(/.test(out)) throw new Error('occt-import-js still builds functions from text');
  return out;
}
