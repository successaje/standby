'use strict';
/* The capital structure: a staircase of glass blocks, ray-traced in one fragment shader.
   No library and no image. Each block is an exact ray/box hit, so edges stay sharp at any size, and
   light through the glass is absorbed by the distance it travels (Beer-Lambert).
   Blocks stand for committed capital; the gold line is the debt to cover, at its real share of it. */
const GLASS_FRAG = `precision highp float;
uniform vec2 uRes; uniform vec3 uEye, uTar; uniform float uFov, uLine, uLineOn, uDark, uTime; uniform vec2 uShift;
uniform vec4 uBox[10]; uniform vec4 uDim[10]; // box: x,z centre, height, glow   dim: half width, half depth, tint, alpha
uniform vec3 uBg;
float hash(vec2 p){ p=fract(p*vec2(123.34,456.21)); p+=dot(p,p+45.32); return fract(p.x*p.y); }
float noise(vec2 p){ vec2 i=floor(p),f=fract(p); f=f*f*(3.-2.*f); return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y); }
void main(){
  vec2 uv=(gl_FragCoord.xy*2.-uRes)/uRes.y - uShift;
  vec3 f=normalize(uTar-uEye), r=normalize(cross(f,vec3(0,1,0))), u=cross(r,f);
  vec3 rd=normalize(f+uFov*(uv.x*r+uv.y*u)), ro=uEye;
  vec3 col=uBg;
  // floor: soft contact shadow, with a little green light carried through the glass
  float tf=-ro.y/rd.y;
  if(rd.y<0.){
    vec3 p=ro+rd*tf; float sh=0., ca=0.;
    for(int i=0;i<10;i++){ vec4 b=uBox[i], d=uDim[i]; if(b.z<.004) continue;
      vec2 q=abs(p.xz-b.xy-vec2(.10,.05)*b.z)-d.xy; float o=length(max(q,0.));
      sh=max(sh,exp(-o*(5.2-1.2*min(b.z,1.9)))*min(1.,.35+b.z)*d.w);
      vec2 q2=abs(p.xz-b.xy-vec2(.55,.12)*b.z)-d.xy*vec2(1.,.8); ca+=exp(-length(max(q2,0.))*3.4)*b.z*.16*d.w; }
    float fade=smoothstep(9.,3.5,length(p.xz-vec2(.3,0.)));
    vec3 shc=mix(vec3(.42,.47,.42),vec3(0.),uDark);
    col=mix(col,col*shc,sh*.62*fade);
    col=mix(col,col*vec3(.74,.9,.78)+uDark*vec3(.01,.05,.03),clamp(ca,0.,.7)*fade);
  }
  // blocks arrive sorted far to near
  for(int i=0;i<10;i++){
    vec4 b=uBox[i], d=uDim[i]; if(b.z<.004||d.w<.004) continue;
    vec3 c=vec3(b.x,b.z*.5,b.y), h=vec3(d.x,b.z*.5,d.y);
    vec3 m=1./rd, n=m*(ro-c), k=abs(m)*h, t1=-n-k, t2=-n+k;
    float tN=max(max(t1.x,t1.y),t1.z), tF=min(min(t2.x,t2.y),t2.z);
    if(tN>tF||tF<0.) continue;
    vec3 pi=ro+rd*tN-c, po=ro+rd*tF-c;
    vec3 nn=-sign(rd)*step(t1.yzx,t1.xyz)*step(t1.zxy,t1.xyz);
    float thick=tF-tN, yy=(pi.y+h.y)/max(b.z,.001);
    // frost: fine grain plus slow, wide variation inside the block
    vec2 sp=abs(nn.y)>.5?pi.xz:(abs(nn.x)>.5?pi.zy:pi.xy);
    float gr=noise(sp*90.+float(i)*7.), cl=noise(sp*1.7+float(i)*3.1+uTime*.05);
    vec3 absorb=mix(vec3(1.55,.62,1.12),vec3(2.7,1.12,2.05),d.z);
    vec3 T=exp(-absorb*thick*(.74+.42*cl));
    vec3 glass=mix(vec3(.47,.66,.52),vec3(.10,.27,.18),d.z);
    glass=mix(glass,glass*.62+vec3(.01,.09,.055),uDark);
    // light pools near the base and the far edge
    float ux=clamp(pi.x/h.x*.5+.5,0.,1.);
    float pool=pow(1.-clamp(yy,0.,1.),2.4)*.75+pow(1.-ux,3.)*.5+pow(ux,7.)*.5+smoothstep(.35,.85,cl)*.22;
    glass+=vec3(.36,.43,.35)*pool*(1.-.35*d.z)*mix(1.,.34,uDark);
    vec3 lit=nn.y>.5?vec3(1.22):(abs(nn.x)>.5?vec3(1.16):vec3(.95));
    float body=1.-exp(-thick*mix(1.35,2.4,uDark));
    vec3 cc=col*T; cc=mix(cc,glass*lit,body*mix(.66,.72,uDark));
    // surface: frosted sheen, stronger at grazing angles
    float fr=pow(1.-abs(dot(rd,nn)),3.);
    float sheen=(nn.y>.5?.30:(abs(nn.x)>.5?.17:.06))+fr*.30;
    cc=mix(cc,mix(vec3(.93,.97,.92),vec3(.55,.78,.64),uDark),sheen*(.8+.2*cl)*mix(1.,.55,uDark));
    cc+=(gr-.5)*.022;
    // edges: bright bevel on the near faces, faint on the far ones
    vec3 e=h-abs(pi); float w=.0022*tN*uFov*5.;
    float ed=nn.y!=0.?min(e.x,e.z):(nn.x!=0.?min(e.y,e.z):min(e.x,e.y));
    cc=mix(cc,mix(vec3(.96,1.,.95),vec3(.66,.92,.77),uDark),(1.-smoothstep(w*.35,w*1.5,ed))*.6);
    vec3 eo=h-abs(po); vec3 so=vec3(min(eo.y,eo.z),min(eo.x,eo.z),min(eo.x,eo.y)); vec3 on=step(abs(eo),vec3(.0008));
    float edo=dot(on,so)/max(dot(on,vec3(1.)),1.);
    cc=mix(cc,cc*1.25+.05,(1.-smoothstep(w*.3,w*2.,edo))*.22);
    // the debt line, where the plane meets the glass
    float wy=pi.y+h.y, dl=abs(wy-uLine);
    if(nn.y<.5&&uLineOn>0.){ float core=1.-smoothstep(.006,.013,dl), halo=exp(-dl*17.);
      cc=mix(cc,vec3(1.,.93,.70),core*uLineOn); cc+=vec3(.55,.38,.09)*halo*.5*uLineOn; }
    cc+=vec3(.17,.20,.13)*b.w*(.3+.7*(1.-yy))*.6;
    col=mix(col,cc,d.w);
  }
  col+=(hash(gl_FragCoord.xy)-.5)*.008;
  gl_FragColor=vec4(col,1.);
}`;

class Glass {
  constructor(canvas, blocks, cam) {
    this.c = canvas; this.blocks = blocks.map((b) => ({ glow: 0, alpha: 1, grow: 0, ...b })); this.cam = { fov: .34, shift: [0, 0], ...cam };
    this.line = 0; this.lineOn = 0; this.t0 = performance.now(); this.px = this.py = 0; this.mx = this.my = 0;
    this.q = 1;
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.ok = false; canvas.classList.remove('lit'); });
    canvas.addEventListener('webglcontextrestored', () => this.init());
  }
  /** Called when the scene first comes into view: browsers allow only a few graphics contexts at once. */
  init() {
    const canvas = this.c, gl = this.gl = canvas.getContext('webgl', { antialias: false, alpha: true, powerPreference: 'low-power' });
    if (!gl) { canvas.classList.add('no-gl'); return; }
    if (gl.isContextLost()) return;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}')); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, GLASS_FRAG));
    gl.linkProgram(p); gl.useProgram(p);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.bindAttribLocation(p, 0, 'p'); gl.vertexAttribPointer(gl.getAttribLocation(p, 'p'), 2, gl.FLOAT, false, 0, 0);
    this.u = {}; for (const n of ['uRes', 'uEye', 'uTar', 'uFov', 'uLine', 'uLineOn', 'uDark', 'uTime', 'uShift', 'uBox', 'uDim', 'uBg']) this.u[n] = gl.getUniformLocation(p, n);
    this.ok = true;
  }
  size() {
    const r = this.c.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2) * this.q, w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
    if (this.c.width !== w || this.c.height !== h) { this.c.width = w; this.c.height = h; }
    return r;
  }
  eye() {
    const { yaw, pitch, dist, target } = this.cam, a = yaw + this.px * .05, b = pitch + this.py * .025;
    return [target[0] + Math.sin(a) * Math.cos(b) * dist, target[1] + Math.sin(b) * dist, target[2] + Math.cos(a) * Math.cos(b) * dist];
  }
  /** Where a point in the scene lands on the canvas, in CSS pixels: used to pin the labels. */
  project(v) {
    const e = this.eye(), t = this.cam.target, sub = (a, b) => a.map((x, i) => x - b[i]), dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
    const norm = (a) => { const l = Math.hypot(...a); return a.map((x) => x / l); }, cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const f = norm(sub(t, e)), r = norm(cross(f, [0, 1, 0])), u = cross(r, f), d = sub(v, e), z = dot(d, f);
    const w = this.c.clientWidth, h = this.c.clientHeight, sx = dot(d, r) / z / this.cam.fov + this.cam.shift[0], sy = dot(d, u) / z / this.cam.fov + this.cam.shift[1];
    return [w / 2 + sx * h / 2, h / 2 - sy * h / 2];
  }
  draw(now, bg, dark) {
    if (!this.ok) return; const gl = this.gl, u = this.u, e = this.eye(); this.size();
    this.px += (this.mx - this.px) * .06; this.py += (this.my - this.py) * .06;
    gl.viewport(0, 0, this.c.width, this.c.height);
    const s = this.blocks.slice().sort((a, b) => a.z - b.z || (e[0] < a.x ? b.x - a.x : a.x - b.x)), box = new Float32Array(40), dim = new Float32Array(40);
    s.slice(0, 10).forEach((b, i) => { box.set([b.x, b.z, b.h * b.grow, b.glow], i * 4); dim.set([b.w / 2, b.d / 2, b.tint, b.alpha], i * 4); });
    gl.uniform2f(u.uRes, this.c.width, this.c.height); gl.uniform3fv(u.uEye, e); gl.uniform3fv(u.uTar, this.cam.target); gl.uniform1f(u.uFov, this.cam.fov); gl.uniform2fv(u.uShift, this.cam.shift);
    gl.uniform1f(u.uLine, this.line); gl.uniform1f(u.uLineOn, this.lineOn); gl.uniform1f(u.uDark, dark); gl.uniform1f(u.uTime, (now - this.t0) / 1000);
    gl.uniform4fv(u.uBox, box); gl.uniform4fv(u.uDim, dim); gl.uniform3fv(u.uBg, bg);
    gl.drawArrays(gl.TRIANGLES, 0, 3); this.c.classList.add('lit');
  }
}
/* Nine blocks, low to high and stepping back, overlapping in view but never in space. */
const STAIR = [
  { x: -2.55, z: 1.55, w: 1.55, d: .34, h: 0.12, tint: .15 }, { x: -2.02, z: 1.16, w: 1.45, d: .34, h: 0.33, tint: .2 }, { x: -1.42, z: .77, w: 1.5, d: .4, h: 0.57, tint: .55 },
  { x: -.78, z: .36, w: 1.3, d: .36, h: 1.07, tint: .5 }, { x: -.30, z: -.04, w: 1.3, d: .36, h: 1.32, tint: .6 }, { x: .28, z: -.45, w: 1.55, d: .42, h: 1.66, tint: 1 },
  { x: .92, z: -.90, w: 1.6, d: .4, h: 2.05, tint: .95 }, { x: 1.42, z: -1.34, w: 1.6, d: .4, h: 2.35, tint: .8 }, { x: 1.98, z: -1.80, w: 1.25, d: .44, h: 2.68, tint: .3 },
];
const STAIR_TOP = STAIR[STAIR.length - 1].h;
