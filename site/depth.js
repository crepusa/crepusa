// 3D layer of the landing page: the hero photo shifts by distance with the pointer, and cards lean towards it.
(() => {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches, hover = matchMedia("(hover:hover)").matches;
  const hero = document.getElementById("top"), canvas = document.getElementById("scene");
  const gl = !still && hover && canvas.getContext("webgl", { alpha: false });
  if (gl) {
    const img = new Image();
    img.onload = () => {
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; }, p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, "attribute vec2 a; varying vec2 v; void main(){ v = a * .5 + .5; gl_Position = vec4(a, 0., 1.); }"));
      gl.attachShader(p, sh(gl.FRAGMENT_SHADER, `precision highp float; varying vec2 v; uniform sampler2D map; uniform vec2 m, fit;
        void main(){ vec2 p = (v - .5) * fit * .93 + .5; float near = 1. - smoothstep(0., .6, p.y);
          p += m * vec2(.034, .017) * (near * near + .08); gl_FragColor = texture2D(map, p); }`));
      gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return; gl.useProgram(p);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.bindAttribLocation(p, 0, "a"); gl.vertexAttribPointer(gl.getAttribLocation(p, "a"), 2, gl.FLOAT, false, 0, 0);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img);
      for (const [k, x] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR]]) gl.texParameteri(gl.TEXTURE_2D, k, x);
      const uM = gl.getUniformLocation(p, "m"), uFit = gl.getUniformLocation(p, "fit");
      let x = 0, y = 0, tx = 0, ty = 0, raf = 0, last = 0;
      const draw = () => { gl.uniform2f(uM, x, y); gl.drawArrays(gl.TRIANGLES, 0, 3); };
      const size = () => {
        const w = hero.clientWidth, h = hero.clientHeight, d = Math.min(devicePixelRatio, 2), r = w / h / (img.width / img.height);
        canvas.width = w * d; canvas.height = h * d; gl.viewport(0, 0, canvas.width, canvas.height); gl.uniform2f(uFit, Math.min(1, r), Math.min(1, 1 / r)); draw();
      };
      // runs only while the photo is still catching up with the pointer
      const step = (n) => { const k = 1 - Math.exp(-Math.min(.05, (n - last) / 1000) * 4); last = n; x += (tx - x) * k; y += (ty - y) * k; draw(); raf = Math.abs(tx - x) + Math.abs(ty - y) > .001 ? requestAnimationFrame(step) : 0; };
      hero.addEventListener("pointermove", (e) => { tx = (e.clientX / innerWidth) * 2 - 1; ty = 1 - (e.clientY / innerHeight) * 2; if (!raf) { last = performance.now(); raf = requestAnimationFrame(step); } }, { passive: true });
      canvas.addEventListener("webglcontextlost", () => hero.classList.remove("deep"));
      new ResizeObserver(size).observe(hero); size(); hero.classList.add("deep");
    };
    img.src = innerWidth > 900 ? "img/hero.jpg" : "img/hero-m.jpg";
  }
  // phones: the step cards are a swipe row, so a tapped step brings its card into view (the page itself never moves)
  const flow = document.getElementById("flow");
  document.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => {
    const n = flow.querySelector(`[data-node="${b.dataset.tab}"]`);
    if (flow.scrollWidth > flow.clientWidth) flow.scrollTo({ left: n.offsetLeft - (flow.clientWidth - n.offsetWidth) / 2, behavior: still ? "auto" : "smooth" });
  }));
  if (!still && hover) document.querySelectorAll(".node,.stat,.guard,.cta").forEach((el) => {
    const max = el.matches(".cta") ? 4 : 11;
    el.addEventListener("pointermove", (e) => { const b = el.getBoundingClientRect(); el.style.setProperty("--ry", ((e.clientX - b.left) / b.width - .5) * max + "deg"); el.style.setProperty("--rx", (.5 - (e.clientY - b.top) / b.height) * max + "deg"); });
    el.addEventListener("pointerleave", () => { el.style.removeProperty("--rx"); el.style.removeProperty("--ry"); });
  });
})();
