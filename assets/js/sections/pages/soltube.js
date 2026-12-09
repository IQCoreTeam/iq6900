// SolTube page module. Loads html/sections/soltube.html into #main_section and
// drives it through the solana adapter (js/codein/browser.js): the soltube
// table lists the videos, the gateway streams each one from its inscription.
(function ($) {
  function SolTube() {
    const templateUrl = "./html/sections/soltube.html?ver=20";
    const SIG = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
    const IMAGE = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+=*$/;

    let api = null;        // window.iqCodeinChains.solana
    let who = null;        // connected wallet (base58)
    let provider = null;   // its wallet provider
    let burner = null;     // derived once per wallet
    let tab = "all";       // "all" | "mine"
    let sort = "popular";  // "popular" | "latest", for the all-videos tab
    const likeCount = new Map(); // video src -> likes
    const liked = new Set();     // srcs the connected wallet liked
    let replyTo = null;    // the comment row being answered
    let commentCursor = null;
    const WALLET = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    let cursor = null;     // gateway cursor for the next page of all videos
    let loading = false;
    let feedGen = 0;       // a fresh load supersedes in-flight ones
    let picked = null;     // { file, name, title, dur, exactDur, height, poster, presets, presetId, ... } then { video, card, encodedPreset } once prepared
    let watching = null;   // row shown in watch.exe
    let videoTool = null;  // cached video_compress.js module (lazy mediabunny)
    let ultraCache = undefined; // cached detectUltraPreset() result (object or null)
    // The upload in flight, kept in this browser only, so a reload can pick it
    // up: { video, card, who, budget }, plus its landed chunk signatures. The shrunk video itself has to be kept
    // because encoding the same file again gives different bytes, and the SDK
    // only skips chunks whose content matches what already landed.
    const kept = $.code_in_v2.keep("iq6900_soltube");
    const profiles = new Map(); // wallet -> its IQ profile lookup, one request per wallet

    // `file` is a video picked on Code In: the upload window opens holding it.
    function init(v, file) {
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.get("menu") !== "soltube") {
          url.search = "";
          url.searchParams.set("menu", "soltube");
          if (v) url.searchParams.set("v", v);
          history.pushState({ menu: "soltube" }, "", url);
        }
      } catch (e) {}
      $.ajax({ url: templateUrl, dataType: "html", type: "get", global: false, success: (html) => {
        $("#main_section").show().empty().append($(html));
        const start = () => { api = window.iqCodeinChains.solana; wire(); loadVideos(); restore(); offerResume(); if (v && SIG.test(v)) openWatch(v); if (file) { openUpload(); pickFile(file); } };
        if (window.iqCodeinChains && window.iqCodeinChains.solana) start();
        else window.addEventListener("iqcodein:ready", start, { once: true });
      }});
    }

    function wire() {
      $("#stb_upload_open").on("click", openUpload);
      $("#stb_tab_all").on("click", () => switchTab("all"));
      $("#stb_tab_mine").on("click", () => switchTab("mine"));
      $("#stb_sort_popular").on("click", () => switchSort("popular"));
      $("#stb_sort_latest").on("click", () => switchSort("latest"));
      $("#stb_like").on("click", toggleLike);
      $("#stb_c_post").on("click", sendComment);
      $("#stb_c_reply_x").on("click", () => setReply(null));
      $("#stb_c_more").on("click", () => loadComments(commentCursor));
      $("#stb_c_note").on("click", "button", withdraw);
      $(window).off("scroll.stb").on("scroll.stb", () => {
        if (!document.getElementById("stb")) { $(window).off("scroll.stb"); return; }
        if (tab === "all" && cursor && window.innerHeight + window.scrollY > document.body.scrollHeight - 600) loadVideos(cursor);
      });
      $("#stb dialog").on("click", "[data-close]", function () { $(this).closest("dialog")[0].close(); });
      $("#stb_upload").on("click", "[data-go]", function () { go($(this).data("go")); });
      $("#stb_key_get").on("click", () => go("paste"));
      $("#stb_key_save").on("click", saveKey);
      $("#stb_key_drop").on("click", () => { api.setRpc(""); rpcNote(); go("price"); });
      $("#stb_pick_btn").on("click", () => $("#stb_file").trigger("click"));
      $("#stb_file").on("change", function () { const file = this.files && this.files[0]; this.value = ""; if (file) pickFile(file); });
      $("#stb_presets").on("click", ".preset", function () { selectPreset($(this).attr("data-preset")); });
      $("#stb_price_go").on("click", toPrice);
      // One title, two places to type it: by the video and on the price step.
      $("#stb_name, #stb_title").on("input", function () { $("#stb_name, #stb_title").not(this).val(this.value); });
      $("#stb_name").on("keydown", (e) => { if (e.key === "Enter") toPrice(); });
      $("#stb_start, #stb_retry").on("click", startUpload);
      $("#stb_resume_go").on("click", resume);
      $("#stb_resume_drop").on("click", discard);
      // Esc must not drop a running upload's window.
      $("#stb_upload").on("cancel", (e) => { if (!$("[data-step=write]").hasClass("hide") && $("#stb_w_fail").hasClass("hide")) e.preventDefault(); });
      $("#stb_watch").on("close", closeWatch);
      $("#stb_play, #stb_video").on("click", togglePlay);
      $("#stb_video").on("timeupdate loadedmetadata", onTime).on("play pause ended", () => $("#stb_play").toggleClass("hide", !$("#stb_video")[0].paused));
      $("#stb_seek").on("click", function (e) {
        const video = $("#stb_video")[0], box = this.getBoundingClientRect();
        if (video.duration) video.currentTime = video.duration * Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
      });
      $("#stb_mute").html(muteIcon).on("click", () => { const video = $("#stb_video")[0]; video.muted = !video.muted; });
      $("#stb_vol").on("input", function () { const video = $("#stb_video")[0]; video.volume = Number(this.value); video.muted = !video.volume; });
      $("#stb_video").on("volumechange", function () {
        $("#stb_mute").toggleClass("off", this.muted).attr("aria-label", this.muted ? "Unmute" : "Mute");
        $("#stb_vol").val(this.muted ? 0 : this.volume);
      });
      $("#stb_full").on("click", () => {
        const box = $("#stb .player")[0], video = $("#stb_video")[0];
        if (document.fullscreenElement) document.exitFullscreen();
        else if (box.requestFullscreen) box.requestFullscreen();
        else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iPhone: only the video itself goes full screen
      });
      $("#stb_share").on("click", () => window.open("https://x.com/intent/tweet?text=" + encodeURIComponent("my video, on-chain forever via @IQLabsOfficial soltube") + "&url=" + encodeURIComponent(api.watchUrl(watching.__txSignature)), "_blank"));
      $("#stb_copy").on("click", function () {
        const $b = $(this), link = api.watchUrl(watching.__txSignature);
        if (!navigator.clipboard) { prompt("copy this link:", link); return; }
        navigator.clipboard.writeText(link).then(() => { $b.text("COPIED"); setTimeout(() => $b.text("COPY LINK"), 1200); }, () => prompt("copy this link:", link));
      });
      $("#stb_scan").on("click", () => window.open(api.solscanUrl(watching.__txSignature), "_blank"));
      $("#stb_again").on("click", () => { $("#stb_watch")[0].close(); openUpload(); });
    }

    // ---- formatting ----
    const short = (address) => address.slice(0, 4) + "..." + address.slice(-4);
    const clock = (seconds) => Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
    const megabytes = (bytes) => (bytes / 1048576).toFixed(1) + " MB";
    const sol = (lamports) => (lamports / 1e9).toFixed(4) + " SOL";
    const span = (seconds) => (seconds < 90 ? Math.max(1, Math.round(seconds)) + " SEC" : Math.round(seconds / 60) + " MIN");
    // Chunks the mp4 occupies on chain: its base64 data URL in 3600-char pieces.
    const chunksOf = (bytes) => Math.ceil((22 + Math.ceil(bytes / 3) * 4) / 3600);
    const muteIcon = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"><path d="M2 6h2.5L8 3v10L4.5 10H2z"></path><path class="on" d="M10.5 5.5a3.5 3.5 0 0 1 0 5M12.3 3.6a6 6 0 0 1 0 8.8"></path><path class="x" d="M10.5 6l4 4M14.5 6l-4 4"></path></svg>';
    const heartIcon = '<svg class="heart" aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M8 14 2.2 8.3a3.4 3.4 0 0 1 4.8-4.8L8 4.5l1-1a3.4 3.4 0 0 1 4.8 4.8z"></path></svg>';
    const playIcon = '<svg aria-hidden="true" width="34" height="34" viewBox="0 0 34 34"><path d="M10 6 L28 17 L10 28 Z" fill="none" stroke="#ff5a4e" stroke-width="2" stroke-linejoin="round"></path></svg>';

    // ---- feed ----
    function switchTab(next) {
      tab = next;
      $("#stb_tab_all").toggleClass("on", tab === "all").text((tab === "all" ? "> " : "  ") + "all videos");
      $("#stb_tab_mine").toggleClass("on", tab === "mine").text((tab === "mine" ? "> " : "  ") + "my videos");
      if (tab === "all" || who) { loadVideos(); return; }
      // "my videos" needs a wallet to know whose. The tab says so in place and
      // asks for one; backing out of the wallet leaves the line, not an alert.
      feedGen++; loading = false;
      $("#stb_grid").empty();
      $("#stb_status").removeClass("hide").find(".ticker").addClass("hide");
      $("#stb_status_text").text("connect a wallet to see your videos.");
      connect((reason) => { if (/no solana wallet/i.test(reason)) $("#stb_status_text").text("no Solana wallet found. install Phantom, Jupiter, Backpack or Solflare to see your videos."); })
        .then((address) => { if (address && tab === "mine") loadVideos(); });
    }

    function switchSort(next) {
      sort = next;
      $("#stb_sort_popular").toggleClass("on", sort === "popular").text((sort === "popular" ? "> " : "  ") + "popular");
      $("#stb_sort_latest").toggleClass("on", sort === "latest").text((sort === "latest" ? "> " : "  ") + "latest");
      if (tab === "all") loadVideos();
    }
    // Popular order needs every video, since likes are not on chain: the whole
    // table is read (capped) and sorted here. Latest order stays paged.
    async function everyVideo(gen) {
      const rows = [];
      let before;
      do {
        const page = await api.readVideos(24, before); // the same page size as the latest view, so both read one gateway cache
        if (gen !== feedGen) return null;
        rows.push(...page.rows);
        before = page.nextCursor;
      } while (before && rows.length < 1000);
      return { rows, nextCursor: null };
    }
    // Like counts for these videos, and which the connected wallet liked. A
    // counter that cannot be reached leaves the counts as they were.
    async function pullLikes(srcs) {
      try {
        for (let i = 0; i < srcs.length; i += 200) {
          const out = await api.readLikes(srcs.slice(i, i + 200), who);
          srcs.slice(i, i + 200).forEach((src) => { likeCount.set(src, out.likes[src] || 0); liked.delete(src); });
          out.liked.forEach((src) => liked.add(src));
        }
      } catch (e) { /* likes are extra: the videos still show */ }
      paintLikes();
    }
    function paintLikes() {
      // a heart and a number; the heart is filled on what this wallet liked
      const heart = ($el, src) => $el.toggleClass("on", liked.has(src)).html(heartIcon).append(document.createTextNode(" " + (likeCount.get(src) || 0)));
      $("#stb_grid [data-likes]").each(function () { heart($(this), $(this).attr("data-likes")); });
      if (!watching) return;
      const mine = liked.has(watching.src);
      heart($("#stb_like"), watching.src).attr({ "aria-pressed": String(mine), "aria-label": mine ? "Take back your like" : "Like this video" });
    }

    async function loadVideos(before) {
      if (loading && before) return;
      const gen = before ? feedGen : ++feedGen;
      loading = true;
      // A first page loads behind card-shaped placeholders; only a further
      // page shows the "loading more" ticker under the cards already there.
      if (!before) {
        $("#stb_grid").empty();
        for (let i = 0; i < 8; i++) $("#stb_grid").append("<div class='card skel' aria-hidden='true'><div class='thumb'></div><div class='info'><span class='av'></span><div style='flex:1;min-width:0'><div class='line'></div><div class='line'></div></div></div></div>");
      }
      $("#stb_status").toggleClass("hide", !before).find(".ticker").removeClass("hide");
      $("#stb_status_text").text("loading more videos...");
      let page;
      const popular = tab === "all" && sort === "popular";
      try { page = tab === "mine" ? await api.readMyVideos(who) : popular ? await everyVideo(gen) : await api.readVideos(24, before); }
      catch (e) { page = null; }
      if (gen !== feedGen) return;
      loading = false;
      $("#stb_grid .skel").remove();
      $("#stb_status").removeClass("hide");
      if (!page) { $("#stb_status .ticker").addClass("hide"); $("#stb_status_text").text("could not load videos. refresh to retry."); return; }
      const rows = page.rows.filter((row) => row && SIG.test(String(row.src)) && row.__txSignature);
      const likesRead = pullLikes(rows.map((row) => row.src));
      if (popular) {
        await likesRead;
        if (gen !== feedGen) return;
        // Most liked first, but a new video starts above the most liked one: it
        // gets a head start worth the top like count plus one, which halves
        // every two days. After that it holds its place on real likes only.
        const top = Math.max(0, ...rows.map((row) => likeCount.get(row.src) || 0)), now = Date.now() / 1000;
        const score = (row) => (likeCount.get(row.src) || 0) + (top + 1) * 0.5 ** ((now - (row.__blockTime || 0)) / 172800);
        rows.sort((a, b) => score(b) - score(a));
      }
      rows.forEach((row) => $("#stb_grid").append(card(row)));
      paintLikes();
      cursor = tab === "all" ? page.nextCursor : null;
      const empty = !$("#stb_grid").children().length;
      $("#stb_status").toggleClass("hide", !cursor && !empty).find(".ticker").toggleClass("hide", empty);
      if (empty) $("#stb_status_text").text(tab === "mine" ? "you have no videos yet." : "no videos yet.");
    }

    function thumb($box, poster) {
      if (IMAGE.test(String(poster))) $box.append($("<img alt=''>").attr("src", poster));
      else $box.append(playIcon);
      return $box;
    }

    function card(row) {
      const owner = String(row.who || "");
      const $thumb = thumb($("<div class='thumb'>"), row.poster).append($("<span class='dur'>").text(clock(Number(row.dur) || 0)));
      hoverPreview($thumb, row);
      const watch = (e) => { e.preventDefault(); openWatch(row.__txSignature, row); };
      const link = () => $("<a>").attr("href", api.watchUrl(row.__txSignature)).on("click", watch);
      const $text = $("<div style='min-width:0'>")
        .append(link().addClass("title").text(String(row.title || "untitled")))
        .append($("<div class='sub who'>").text(short(owner)))
        .append($("<div class='sub'>").text($.code_in_v2.relTime(row.__blockTime) + " ago · " + megabytes(Number(row.size) || 0)).append(" · ").append($("<span class='likes'>").attr("data-likes", row.src)));
      const $avatar = $("<button type='button' class='av' aria-label='Open uploader profile' aria-haspopup='dialog'>").text(owner.slice(0, 2)).on("click", () => openProfile(owner));
      profileOf(owner).then((profile) => {
        if (profile.name) $text.find(".who").text(profile.name);
        face($avatar, owner, profile);
      });
      return $("<div class='card'>").append(link().append($thumb)).append($("<div class='info'>").append($avatar).append($text));
    }

    // Resting the pointer on a card plays its video there, muted, with a bar
    // to skip along it and the frame under the pointer shown above the bar.
    // Nothing is fetched until the pointer has stayed, and all of it is torn
    // down on leaving so a pass over the grid starts no downloads.
    function hoverPreview($thumb, row) {
      if (!window.matchMedia("(hover: hover)").matches) return;
      let timer = 0;
      $thumb.on("mouseenter", () => { timer = setTimeout(start, 400); }).on("mouseleave", () => {
        clearTimeout(timer);
        $thumb.find("video").each(function () { this.pause(); this.removeAttribute("src"); this.load(); });
        $thumb.removeClass("live").find(".pv").remove();
      });
      function start() {
        const video = $("<video class='pv' muted playsinline>").attr("src", api.mediaUrl(row.src))[0];
        const peek = $("<video muted playsinline preload='auto'>").attr("src", video.src)[0];
        const $fill = $("<div>"), $time = $("<span>");
        const $peek = $("<div class='pv peek hide'>").append(peek).append($time);
        const $scrub = $("<div class='pv scrub'>").append($("<div>").append($fill));
        const part = (e) => { const box = $scrub[0].getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - box.left - 10) / (box.width - 20))); };
        const stay = (e) => { e.preventDefault(); e.stopPropagation(); }; // the card is a link to the watch window
        $scrub.on("mousemove", (e) => {
          if (!video.duration) return;
          peek.currentTime = part(e) * video.duration;
          $time.text(clock(peek.currentTime));
          $peek.removeClass("hide").css("left", "clamp(70px, " + (e.clientX - $thumb[0].getBoundingClientRect().left) + "px, calc(100% - 70px))");
        }).on("mouseleave", () => $peek.addClass("hide"))
          .on("click", (e) => { stay(e); if (video.duration) video.currentTime = part(e) * video.duration; });
        const $mute = $("<button type='button' class='pv muter off' aria-label='Unmute'>").html(muteIcon).on("click", (e) => {
          stay(e); video.muted = !video.muted;
          $mute.toggleClass("off", video.muted).attr("aria-label", video.muted ? "Unmute" : "Mute");
        });
        $(video).on("timeupdate", () => { if (video.duration) $fill.css("width", (video.currentTime / video.duration * 100) + "%"); });
        $thumb.addClass("live").append(video, $scrub, $peek, $mute);
        video.play().catch(() => {});
      }
    }

    function profileOf(owner) {
      if (!profiles.has(owner)) profiles.set(owner, api.readProfile(owner));
      return profiles.get(owner);
    }
    // Fill an avatar with the profile picture; the wallet's initials stay
    // when there is none or it fails to load.
    function face($box, owner, profile) {
      if (!profile.picture) return;
      $box.empty().append($("<img alt=''>").attr("src", profile.picture).on("error", () => $box.empty().text(owner.slice(0, 2))));
    }

    // ---- profile.exe ----
    // The uploader's IQ profile: its picture and name when the wallet has set
    // them on browser.iqlabs.dev, the wallet's initials and address until then.
    function openProfile(owner) {
      const url = api.profileUrl(owner);
      $("#stb_p_face").attr("href", url).empty().text(owner.slice(0, 2));
      $("#stb_p_name").text(short(owner));
      $("#stb_p_url").text("browser.iqlabs.dev/" + owner);
      $("#stb_p_open").attr("href", url);
      // Editing happens on your own profile page; without a connected wallet the browser's home leads there.
      $("#stb_p_how").attr("href", who ? api.profileUrl(who) : "https://browser.iqlabs.dev/");
      $("#stb_profile_win").data("owner", owner)[0].showModal();
      profileOf(owner).then((profile) => {
        if ($("#stb_profile_win").data("owner") !== owner) return;
        if (profile.name) $("#stb_p_name").text(profile.name);
        face($("#stb_p_face"), owner, profile);
      });
    }

    // ---- watch.exe ----
    async function openWatch(sig, row, refunded) {
      const dialog = $("#stb_watch")[0];
      watching = row || await api.readVideo(sig);
      if (!watching || !SIG.test(String(watching.src))) { alert("this video could not be found."); return; }
      const owner = String(watching.who || ""), size = Number(watching.size) || 0;
      const video = $("#stb_video")[0];
      play(watching);
      if (IMAGE.test(String(watching.poster))) video.poster = watching.poster; else video.removeAttribute("poster");
      $("#stb_play").removeClass("hide");
      $("#stb_cur").text("0:00"); $("#stb_len").text(clock(Number(watching.dur) || 0));
      $("#stb_seek > div > div").css("width", "0%");
      $("#stb_v_title").text(String(watching.title || "untitled"));
      $("#stb_v_meta").text("owner: " + short(owner) + " · sig: " + sig.slice(0, 8) + "..." + sig.slice(-6) + " · " + megabytes(size) + " · " + chunksOf(size).toLocaleString() + " chunks · " +
        (refunded === undefined ? $.code_in_v2.relTime(watching.__blockTime) + " ago" : "just now"));
      $("#stb_profile").attr("href", api.profileUrl(owner));
      ownerControls();
      paintLikes();
      pullLikes([watching.src]);
      setReply(null);
      $("#stb_c_body").val("");
      loadComments();
      $("#stb_won, #stb_won_note").toggleClass("hide", refunded === undefined);
      $("#stb_won_refund").text(refunded ? sol(refunded) + " went back to your wallet." : "");
      try { const url = new URL(window.location.href); url.searchParams.set("v", sig); history.replaceState(history.state, "", url); } catch (e) {}
      if (!dialog.open) dialog.showModal();
    }
    // The gateway rebuilds a large video from chain the first time anyone asks
    // for it, and answers "preparing" until it is done. The window says so and
    // asks again by itself, so the viewer can wait here or come back later.
    async function play(row) {
      const video = $("#stb_video")[0], url = api.mediaUrl(row.src);
      video.removeAttribute("src"); video.load();
      for (;;) {
        let status = 0;
        try { status = (await fetch(url, { headers: { Range: "bytes=0-0" } })).status; } catch (e) { /* unreachable: let the player report it */ }
        if (watching !== row) return;
        $("#stb_wait").toggleClass("hide", status !== 202);
        if (status !== 202) break;
        await new Promise((resolve) => setTimeout(resolve, 5000));
        if (watching !== row) return;
      }
      video.src = url;
    }
    function closeWatch() {
      watching = null;
      $("#stb_wait").addClass("hide");
      const video = $("#stb_video")[0];
      video.pause(); video.removeAttribute("src"); video.load();
      try { const url = new URL(window.location.href); url.searchParams.delete("v"); history.replaceState(history.state, "", url); } catch (e) {}
    }
    // ---- likes and comments ----
    const signBytes = async (bytes) => { const out = await provider.signMessage(bytes, "utf8"); return out.signature || out; };
    async function toggleLike() {
      const video = watching;
      if (!video || !await connect()) return;
      await pullLikes([video.src]); // this wallet's own like, now that there is a wallet
      const on = !liked.has(video.src);
      $("#stb_like").prop("disabled", true);
      try {
        const out = await api.setLike(video.src, on, who, signBytes);
        likeCount.set(video.src, out.likes);
        if (out.liked) liked.add(video.src); else liked.delete(video.src);
      } catch (e) { alert(String((e && e.message) || e)); }
      $("#stb_like").prop("disabled", false);
      paintLikes();
    }
    function setReply(row) {
      replyTo = row;
      $("#stb_c_reply").toggleClass("hide", !row).find("span").text(row ? short(String(row.who || "")) : "");
      if (row) $("#stb_c_body").trigger("focus");
    }
    function comment(row) {
      const owner = String(row.who || ""), known = WALLET.test(owner);
      const $who = $("<span>").text(short(owner));
      // the same avatar as a video card: initials, then the profile picture, opening profile.exe
      const $avatar = $("<button type='button' class='av' aria-label='Open commenter profile' aria-haspopup='dialog'>").text(owner.slice(0, 2)).prop("disabled", !known).on("click", () => openProfile(owner));
      if (known) profileOf(owner).then((profile) => {
        if (profile.name) $who.text(profile.name);
        face($avatar, owner, profile);
      });
      return $("<div class='cmt'>").attr("data-sig", row.__txSignature)
        .append($("<div class='crowx'>").append($avatar).append($("<div class='ctext'>")
          .append($("<div class='chead'>").append($who).append(document.createTextNode(" · " + $.code_in_v2.relTime(row.__blockTime) + " ago")))
          .append($("<div class='cbody'>").text(String(row.body)))
          .append($("<button type='button' class='skip'>").text("reply").on("click", async () => { if (await connect()) setReply(row); }))))
        .append("<div class='kids'></div>");
    }
    // Top-level comments newest first; an answer sits under the comment it
    // answers when that one is on the page, oldest answer first.
    function place(rows) {
      const $list = $("#stb_c_list");
      rows.filter((row) => !row.parent).forEach((row) => $list.append(comment(row)));
      rows.filter((row) => row.parent).reverse().forEach((row) => {
        const $parent = $list.find(".cmt").filter(function () { return $(this).attr("data-sig") === row.parent; }).first();
        ($parent.length ? $parent.children(".kids") : $list).append(comment(row));
      });
    }
    async function loadComments(before) {
      const video = watching;
      if (!before) $("#stb_c_list").html("<div class='empty'>loading comments...</div>");
      const page = await api.readComments(video.src, 50, before).catch(() => null);
      if (watching !== video) return;
      if (!before) $("#stb_c_list").empty();
      if (!page) { $("#stb_c_list").append("<div class='empty'>could not load comments.</div>"); return; }
      place(page.rows.filter((row) => row.__txSignature));
      commentCursor = page.nextCursor;
      $("#stb_c_more").toggleClass("hide", !commentCursor);
      if (!$("#stb_c_list").children().length) $("#stb_c_list").append("<div class='empty'>no comments yet.</div>");
    }
    async function sendComment() {
      const video = watching, body = String($("#stb_c_body").val()).trim();
      if (!video || !body) return;
      const keys = await signer();
      if (!keys) return;
      $("#stb_c_post").prop("disabled", true).text("INSCRIBING...");
      try {
        const out = await api.postComment({ connection: api.connect(), wallet: keys.wallet, burner: keys.burner, src: video.src, body, parent: replyTo ? replyTo.__txSignature : "" });
        if (watching === video) {
          $("#stb_c_list .empty").remove();
          const $new = comment({ ...out.row, __txSignature: out.sig, __blockTime: Math.floor(Date.now() / 1000) });
          const $parent = $("#stb_c_list .cmt").filter(function () { return $(this).attr("data-sig") === out.row.parent; }).first();
          if ($parent.length) $parent.children(".kids").append($new); else $("#stb_c_list").prepend($new);
          $("#stb_c_body").val(""); setReply(null);
        }
      } catch (e) { alert(String((e && e.message) || e)); }
      $("#stb_c_post").prop("disabled", false).text("COMMENT");
      const left = await api.connect().getBalance(keys.burner.publicKey).catch(() => 0);
      $("#stb_c_note").text("// your comment key holds " + sol(left) + ". ").append(left ? $("<button type='button' class='skip'>").text("withdraw") : "");
    }
    async function withdraw() {
      const keys = await signer();
      if (!keys) return;
      const back = await api.sweep(api.connect(), keys.burner, keys.wallet.publicKey).catch(() => 0);
      $("#stb_c_note").text("// " + sol(back) + " went back to your wallet.");
    }

    function togglePlay() { const video = $("#stb_video")[0]; if (video.paused) video.play(); else video.pause(); }
    function onTime() {
      const video = this;
      $("#stb_cur").text(clock(video.currentTime));
      if (video.duration) $("#stb_seek > div > div").css("width", (video.currentTime / video.duration * 100) + "%");
    }

    // ---- wallet ----
    // Pick up a wallet that already trusts this site, without a popup, so the
    // owner's own controls show on a fresh page load.
    async function restore() {
      try {
        const address = await api.connectWallet({ onlyIfTrusted: true });
        if (!address || who) return;
        who = address; provider = api.getWalletProvider();
        ownerControls();
      } catch (e) { /* locked or unapproved wallet: stay signed out */ }
    }
    // Controls only the uploader gets on the video open in watch.exe. Launching
    // lives on inscribe.codes; the link names the video so it can be picked up there.
    function ownerControls() {
      const mine = !!watching && !!who && watching.who === who;
      $("#stb_token").toggleClass("hide", !mine).attr("href", mine ? "https://inscribe.codes/?view=token&video=" + encodeURIComponent(watching.__txSignature) : null);
      $("#stb_nft").toggleClass("hide", !mine).attr("href", mine ? "https://inscribe.codes/?view=nft&single=" + encodeURIComponent(watching.__txSignature) : null);
    }

    // Connects the saved or only wallet; the picker opens only when several
    // could connect. Resolves to the address, or null when the user backs out.
    async function connect(fail = alert) {
      let address;
      try { address = await api.connectWallet({}); }
      catch (e) {
        if (!/choose a solana wallet/i.test(String(e && e.message))) { fail(String((e && e.message) || e)); return null; }
        const walletId = await pickWallet();
        if (!walletId) return null;
        try { address = await api.connectWallet({ walletId }); }
        catch (e2) { fail(String((e2 && e2.message) || e2)); return null; }
      }
      if (!address) return null;
      if (address !== who) burner = null;
      who = address; provider = api.getWalletProvider();
      ownerControls();
      return who;
    }
    function pickWallet() {
      const dialog = $("#stb_wallet")[0], $box = $("#stb_wallets").empty();
      api.getWallets().forEach((wallet) => {
        const $b = $("<button type='button' class='btn ghost'>").on("click", () => dialog.close(wallet.id));
        if (IMAGE.test(String(wallet.icon)) || /^data:image\/svg\+xml;base64,/.test(String(wallet.icon))) $b.append($("<img alt=''>").attr("src", wallet.icon));
        $box.append($b.append(document.createTextNode(wallet.name)));
      });
      dialog.returnValue = "";
      return new Promise((resolve) => {
        $(dialog).one("close", () => resolve(dialog.returnValue));
        dialog.showModal();
      });
    }
    // The wallet and its burner for a write, or null when the user backs out.
    // The wallet is re-read each time so an account switched in the extension
    // is never charged under the previous account's burner.
    async function signer() {
      if (!await connect()) return null;
      const walletProvider = provider;
      if (!burner) {
        burner = await api.deriveBurner(async (message) => {
          const out = await walletProvider.signMessage(message, "utf8");
          return out.signature || out;
        });
      }
      return { burner, wallet: { publicKey: walletProvider.publicKey, signTransaction: (tx) => walletProvider.signTransaction(tx) } };
    }

    // ---- soltube_upload.exe ----
    function go(step) {
      if (step === "price" && !(picked && picked.budget)) step = "pick"; // the key step can be reached before a price exists
      $("#stb_key_drop").toggleClass("hide", !api.hasOwnRpc());
      $("#stb_upload section").each(function () { $(this).toggleClass("hide", $(this).data("step") !== step); });
    }
    function openUpload() {
      go("pick");
      if (!$("#stb_upload")[0].open) $("#stb_upload")[0].showModal();
    }
    function saveKey() {
      const value = $("#stb_key").val().trim();
      if (!value) { $("#stb_key").trigger("focus"); return; }
      api.setRpc(/^https?:\/\//i.test(value) ? value : "https://mainnet.helius-rpc.com/?api-key=" + encodeURIComponent(value));
      $("#stb_key").val("");
      rpcNote();
      go("price");
    }
    // The key step is optional and sits behind this one line of the price step.
    function rpcNote() {
      $("#stb_speed").text(api.hasOwnRpc() ? "uploading through your own RPC key." : "want it faster?");
      $("#stb_key_open").text(api.hasOwnRpc() ? "change it" : "use your own RPC key");
    }

    async function getVideoTool() {
      if (!videoTool) videoTool = await api.videoTool();
      return videoTool;
    }
    async function getUltraPreset(tool) {
      if (ultraCache === undefined) ultraCache = await tool.detectUltraPreset();
      return ultraCache;
    }
    // Pre-encode list-row byte size using the chosen poster and placeholder base58 sig/wallet.
    function estimateRowBytes(item, preset, estRaw) {
      const title = item.title || item.name.replace(/\.[^.]+$/, "").slice(0, 100);
      const res = preset.id === "original" ? item.height : Math.min(preset.height || item.height, item.height);
      const row = JSON.stringify({ src: "1".repeat(88), title, poster: item.poster, dur: item.dur, res, size: estRaw, who: "1".repeat(44) });
      return new TextEncoder().encode(row).length;
    }
    function presetNoteText(item, opt) {
      if (!opt) return "";
      if (opt.id === "original") {
        if (item.fastStart && item.fastStart.needsRemux) return "original keeps your encoded frames and moves the moov header to the start for streaming.";
        if (item.autoOriginal) return "auto-selected original: your file is already smaller than 480p and uploads with zero re-encoding.";
        return "original uploads your exact file with zero re-encoding.";
      }
      if (opt.id === "ultra") return opt.compatNote || "";
      if (opt.id === "240p") return "240p saver: ~3x smaller and cheaper than 480p. universal h264 + aac mp4.";
      if (opt.id === "360p") return "360p balanced: ~1.7x smaller than 480p. universal h264 + aac mp4.";
      return "480p standard: higher detail, larger upload. universal h264 + aac mp4.";
    }
    function renderPresets(tool) {
      if (!picked || !tool) return;
      const $list = $("#stb_presets").empty();
      const selected = picked.presets.find((p) => p.id === picked.presetId) || picked.presets[0];
      const maxBytes = tool.MAX_MEDIA_BYTES;
      picked.presets.forEach((opt) => {
        const on = selected && opt.id === selected.id;
        const estRaw = opt.enabled ? tool.estimatePresetBytes(opt, picked.exactDur, picked.file.size) : 0;
        const over = opt.enabled && estRaw > maxBytes;
        let stat;
        if (!opt.enabled) {
          stat = opt.disabledReason || "unavailable";
        } else if (over) {
          stat = (opt.id === "original" ? "" : "~") + megabytes(estRaw) + " · over 100 MiB";
        } else {
          const dataBytes = tool.dataUrlByteLength(estRaw, opt.mime || "video/mp4");
          const budget = api.videoBudget(dataBytes, estimateRowBytes(picked, opt, estRaw), 0);
          const pre = opt.id === "original" ? "" : "~";
          stat = pre + megabytes(estRaw) + " · " + pre + budget.chunks.toLocaleString() + " ch · " + pre + sol(budget.network + budget.fee);
        }
        const $btn = $("<button type='button' class='preset' role='radio'>")
          .attr("data-preset", opt.id)
          .attr("aria-checked", on ? "true" : "false")
          .prop("disabled", !opt.enabled)
          .toggleClass("on", Boolean(on))
          .toggleClass("over", Boolean(over))
          .append($("<span class='pl'>")
            .append($("<span class='pname'>").text((on ? "[*] " : "[ ] ") + opt.label))
            .append($("<span class='ptag'>").text(opt.tag)))
          .append($("<span class='pstat'>").text(stat));
        $list.append($btn);
      });
      $("#stb_presets_box").removeClass("hide");
      const note = presetNoteText(picked, selected);
      $("#stb_preset_note").toggleClass("warn", Boolean(selected && selected.id === "ultra")).text(note);

      const selectedBytes = selected && selected.enabled ? tool.estimatePresetBytes(selected, picked.exactDur, picked.file.size) : 0;
      const blocked = !selected || !selected.enabled || selectedBytes > maxBytes;
      $("#stb_price_go").prop("disabled", blocked).text("SEE THE PRICE →");
      if (selected && selected.enabled && selectedBytes > maxBytes) {
        $("#stb_pick_note").addClass("warn").text("estimated size (" + megabytes(selectedBytes) + ") exceeds the 100 MiB gateway limit. pick a smaller preset (240p or ultra).");
      } else {
        $("#stb_pick_note").removeClass("warn").text("mp4 or webm. nothing is sent and nothing is charged yet.");
      }
    }
    function selectPreset(id) {
      if (!picked || !videoTool) return;
      const opt = picked.presets.find((p) => p.id === id);
      if (!opt || !opt.enabled) return;
      if (picked.presetId !== id) {
        picked.presetId = id;
        // Drop any cached prepare/quote output when the user switches preset.
        if (picked.encodedPreset !== id) {
          picked.video = null;
          picked.card = null;
          picked.budget = null;
          picked.landed = null;
          picked.encodedPreset = null;
          picked.prepNote = null;
        }
      }
      renderPresets(videoTool);
    }

    // Read the chosen file's length and frame size, inspect faststart, and grab its poster frame.
    function pickFile(file) {
      const probe = document.createElement("video"), url = URL.createObjectURL(file);
      probe.muted = true; probe.preload = "auto"; probe.src = url;
      const fail = () => { URL.revokeObjectURL(url); $("#stb_pick_note").addClass("warn").text("this file could not be read as a video. choose an mp4 or webm."); };
      probe.onerror = fail;
      probe.onloadedmetadata = () => {
        probe.currentTime = Number.isFinite(probe.duration) && probe.duration > 0 ? Math.min(1, probe.duration / 2) : 0.01;
      };
      probe.onseeked = async () => {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = probe.videoWidth; canvas.height = probe.videoHeight;
          const context = canvas.getContext("2d");
          context.drawImage(probe, 0, 0);
          const [image, tool] = await Promise.all([
            api.compressImage(context.getImageData(0, 0, canvas.width, canvas.height), { maxEdge: 320, quality: 60 }),
            getVideoTool(),
          ]);
          const [poster, sourceMime, ultra] = await Promise.all([
            dataUrl(image.bytes, image.mime),
            tool.detectVideoMime(file),
            getUltraPreset(tool),
          ]);
          const fastStart = sourceMime === "video/mp4" ? await tool.inspectMp4FastStart(file) : null;
          const exactDur = Number.isFinite(probe.duration) && probe.duration > 0 ? probe.duration : 0;
          const dur = Math.round(exactDur);
          const originalEligible = Boolean(sourceMime) && file.size > 0 && file.size <= tool.MAX_MEDIA_BYTES;
          const origTag = !sourceMime ? "mp4/webm only"
            : file.size > tool.MAX_MEDIA_BYTES ? "over 100 MiB limit"
            : sourceMime === "video/webm" ? "keep webm · no re-encode"
            : fastStart && fastStart.needsRemux ? "keep file · faststart remux"
            : "keep file · no re-encode";
          const presets = [
            {
              id: "original",
              label: "ORIGINAL",
              tag: origTag,
              mime: sourceMime || "video/mp4",
              height: probe.videoHeight,
              enabled: originalEligible,
              disabledReason: !sourceMime ? "mp4/webm only" : file.size > tool.MAX_MEDIA_BYTES ? "over 100 MiB limit" : null,
            },
            { ...tool.VIDEO_PRESETS["240p"], label: "240P", enabled: true },
            { ...tool.VIDEO_PRESETS["360p"], label: "360P", enabled: true },
            { ...tool.VIDEO_PRESETS["480p"], label: "480P", enabled: true },
            ultra
              ? { ...ultra, label: "ULTRA", enabled: true }
              : { id: "ultra", label: "ULTRA", tag: "av1/vp9 + opus", enabled: false, disabledReason: "unsupported in browser" },
          ];
          const defaultId = tool.chooseDefaultPreset({ fileSize: file.size, durationSeconds: exactDur, originalEligible, presets: tool.VIDEO_PRESETS });
          picked = {
            file, name: file.name, title: file.name.replace(/\.[^.]+$/, "").slice(0, 100),
            dur, exactDur, height: probe.videoHeight, poster,
            sourceMime, fastStart, originalEligible, presets,
            presetId: defaultId, autoOriginal: defaultId === "original",
            encodedPreset: null, video: null, card: null, budget: null, prepNote: null,
          };
          URL.revokeObjectURL(url);
          thumb($("#stb_pick_thumb").empty(), picked.poster);
          $("#stb_pick_name").text(picked.name);
          $("#stb_pick_dur").text(clock(picked.dur) + " · " + picked.height + "p · " + megabytes(file.size));
          $("#stb_pick_btn").text("CHOOSE ANOTHER");
          // Asked for here, next to the video, where it is not skipped. Left
          // empty with the file name as the hint: that name is the fallback.
          $("#stb_name, #stb_title").val("").attr("placeholder", picked.title);
          $("#stb_name_box").removeClass("hide");
          renderPresets(tool);
          $("#stb_name").trigger("focus");
        } catch (e) { console.error("[soltube] poster failed:", e); fail(); }
      };
    }
    const dataUrl = (bytes, mime) => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob([bytes], { type: mime }));
    });

    // Prepare the video using the chosen preset, then quote this wallet's exact price for it.
    async function toPrice() {
      if (!picked) return;
      const tool = await getVideoTool();
      const opt = picked.presets.find((p) => p.id === picked.presetId);
      if (!opt || !opt.enabled) return;
      const estBytes = tool.estimatePresetBytes(opt, picked.exactDur, picked.file.size);
      if (estBytes > tool.MAX_MEDIA_BYTES) {
        $("#stb_pick_note").addClass("warn").text("estimated size (" + megabytes(estBytes) + ") exceeds the 100 MiB gateway limit. pick a smaller preset (240p or ultra).");
        return;
      }
      const $b = $("#stb_price_go").prop("disabled", true);
      let retry = false;
      try {
        if (!picked.video || picked.encodedPreset !== opt.id) {
          const verb = opt.id === "original" ? "REMUXING " : "SHRINKING ";
          if (opt.id === "original") $b.text("PREPARING...");
          const out = await api.prepareVideo(picked.file, opt, (p) => $b.text(verb + Math.round(p * 100) + "%"));
          if (out.bytes.length > tool.MAX_MEDIA_BYTES) {
            throw new Error("video exceeds the 100 MiB gateway limit. pick a smaller preset (240p or ultra).");
          }
          picked.video = await dataUrl(out.bytes, out.mime);
          picked.encodedPreset = opt.id;
          picked.prepNote = out.note || null;
          const res = opt.id === "original" ? picked.height : Math.min(opt.height, picked.height);
          picked.card = { title: picked.title, poster: picked.poster, dur: picked.dur, res, size: out.bytes.length };
        }
        $b.text("CONNECTING WALLET...");
        const keys = await signer();
        if (!keys) return;
        const budget = await api.quoteVideo({ connection: api.connect(), wallet: keys.wallet, burner: keys.burner, video: picked.video, card: picked.card });
        picked.budget = budget;
        $("#stb_price_file").text(picked.name + " · " + clock(picked.dur) + " · " + opt.id);
        $("#stb_price_size").text(megabytes(picked.card.size));
        $("#stb_price_note").toggleClass("hide", !picked.prepNote).text(picked.prepNote || "");
        $("#stb_cost").text(sol(budget.network + budget.fee));
        $("#stb_time").text(span(budget.seconds));
        $("#stb_r_chunks").text("x " + budget.chunks.toLocaleString());
        $("#stb_r_network").text(sol(budget.network));
        $("#stb_r_fee").text(sol(budget.fee));
        $("#stb_r_rent_row").toggleClass("hide", !budget.accountRent);
        $("#stb_r_rent").text(sol(budget.accountRent));
        $("#stb_r_buffer").text(sol(budget.buffer));
        $("#stb_r_total").text(sol(budget.total));
        rpcNote();
        go("price");
      } catch (e) {
        console.error("[soltube] price failed:", e);
        const why = String((e && e.message) || e);
        // The price is read through the saved key. One that was revoked or
        // locked to another address is dropped and the default RPC carries
        // on; the price step then offers the key again.
        if (api.hasOwnRpc() && /\b40[13]\b|forbidden|unauthori[sz]ed|failed to fetch/i.test(why)) {
          api.setRpc("");
          retry = true;
        } else $("#stb_pick_note").addClass("warn").text("could not prepare this video: " + why);
      } finally {
        const current = picked && picked.presets && picked.presets.find((p) => p.id === picked.presetId);
        const over = Boolean(current && current.enabled && tool.estimatePresetBytes(current, picked.exactDur, picked.file.size) > tool.MAX_MEDIA_BYTES);
        $b.prop("disabled", !current || !current.enabled || over).text("SEE THE PRICE →");
      }
      if (retry) toPrice();
    }

    function stage(name) {
      const order = ["ready", "funded", "writing", "listing", "refund", "done"], at = order.indexOf(name);
      $("#stb_w_check li").each(function () {
        const i = order.indexOf($(this).data("stage")), label = $(this).data("label") || $(this).text();
        $(this).data("label", label).toggleClass("done", i < at).toggleClass("now", i === at)
          .text((i < at ? "[x] " : i === at ? "[>] " : "[ ] ") + label);
      });
    }
    // The SDK reports landed chunks once per send window (60 chunks on the
    // public RPC, 1500 on a user's own), not per chunk, so a small upload can
    // go from nothing to all in one report. Until the first report there is no
    // amount to show: the bar only signals activity.
    // `attempt` is { at, percent }: when and where this attempt's own sending
    // was first seen. A resume starts partway, and chunks that landed before it
    // are not this attempt's speed.
    function progress(percent, attempt) {
      const budget = picked.budget, sent = Math.round(budget.chunks * percent / 100);
      const waiting = percent <= 0;
      $("#stb_w_bar").toggleClass("wait", waiting);
      if (waiting) {
        $("#stb_w_bar").removeAttr("aria-valuenow");
        $("#stb_w_pct").text("SENDING");
        $("#stb_w_left").text("progress appears as chunks land");
        $("#stb_w_chunks").text(budget.chunks.toLocaleString() + " to send");
        $("#stb_w_speed").text("-");
        $("#stb_w_spent").text("-");
        return;
      }
      $("#stb_w_pct").text(Math.round(percent) + "%");
      $("#stb_w_bar").attr("aria-valuenow", Math.round(percent)).children().css("width", percent + "%");
      if (attempt.percent === null) { attempt.percent = percent; attempt.at = Date.now(); }
      const rate = budget.chunks * (percent - attempt.percent) / 100 / ((Date.now() - attempt.at) / 1000);
      $("#stb_w_left").text(rate > 0 && percent < 100 ? "about " + span((budget.chunks - sent) / rate).toLowerCase() + " left" : "");
      $("#stb_w_chunks").text(sent.toLocaleString() + " / " + budget.chunks.toLocaleString());
      $("#stb_w_speed").text(rate > 0 ? rate.toFixed(1) + " per second" : "-");
      $("#stb_w_spent").text(sol((budget.network + budget.fee) * percent / 100));
    }

    // ---- an unfinished upload, after a reload ----
    async function offerResume() {
      const upload = await kept("readonly", (store) => store.get("current")).catch(() => null);
      $("#stb_resume").toggleClass("hide", !upload);
      if (upload) $("#stb_resume_what").text(upload.card.title + " · " + megabytes(upload.card.size) + " · wallet " + short(upload.who));
    }
    // Continue it with the wallet that started it: the same burner holds its
    // funds and the session its landed chunks, so only the rest is sent.
    async function resume() {
      const upload = await kept("readonly", (store) => store.get("current")).catch(() => null);
      if (!upload) return offerResume();
      const keys = await signer();
      if (!keys) return;
      if (who !== upload.who) { alert("this upload was started by wallet " + short(upload.who) + ". connect that wallet to resume it."); return; }
      const landed = await kept("readonly", (store) => store.get("landed")).catch(() => null);
      picked = { video: upload.video, card: upload.card, budget: upload.budget, landed: new Map(landed || []) };
      $("#stb_title").val(upload.card.title);
      if (!$("#stb_upload")[0].open) $("#stb_upload")[0].showModal();
      startUpload();
    }
    // Drop it and send whatever its burner still holds back to the wallet.
    // Chunks already written stay on chain and their fees are spent.
    async function discard() {
      if (!confirm("discard this unfinished upload? what was already written stays on chain and is not refunded.")) return;
      await kept("readwrite", (store) => store.clear()).catch(() => {});
      offerResume();
      const keys = await signer();
      if (!keys) return;
      const back = await api.sweep(api.connect(), keys.burner, keys.wallet.publicKey).catch(() => 0);
      if (back) alert(sol(back) + " went back to your wallet.");
    }

    // The chunk signatures that landed, kept beside the upload and written at
    // most every 3 s. A resume takes each chunk's index from them instead of
    // reading every landed transaction back from the RPC.
    let landedTimer = 0;
    function saveLanded(job) {
      if (landedTimer) return;
      landedTimer = setTimeout(() => {
        landedTimer = 0;
        if (picked === job) kept("readwrite", (store) => store.put([...job.landed], "landed")).catch(() => {});
      }, 3000);
    }

    // CONFIRM + START, RETRY and RESUME all land here: the engine resumes a
    // stalled upload from the chunks that already landed.
    async function startUpload() {
      const keys = await signer();
      if (!keys) return;
      picked.card.title = $("#stb_title").val().trim().slice(0, 100) || picked.card.title;
      const job = picked;
      job.landed = job.landed || new Map();
      await kept("readwrite", (store) => { store.put([...job.landed], "landed"); return store.put({ video: picked.video, card: picked.card, who, budget: picked.budget }, "current"); }).catch((e) => console.warn("[soltube] this upload will not survive a reload:", e));
      offerResume();
      $("#stb_w_file").text(picked.card.title + " · " + megabytes(picked.card.size));
      $("#stb_w_live").text("// WRITING TO SOLANA · KEEP THIS TAB OPEN");
      $("#stb_w_fail").addClass("hide");
      $("#stb_w_note").text("// if the network stalls, a RETRY button appears here and continues from where it stopped. your SOL stays in your session account until then.");
      go("write"); stage("ready");
      const attempt = { at: 0, percent: null };
      progress(0, attempt);
      let paid = false; // whether this attempt got as far as the funding transfer
      try {
        const result = await api.uploadVideo({
          connection: api.connect(), wallet: keys.wallet, burner: keys.burner, video: picked.video, card: picked.card, speed: api.uploadSpeed(),
          resume: { known: job.landed, onLanded: (signature, index) => { job.landed.set(signature, index); saveLanded(job); } },
          onProgress: (percent) => progress(percent, attempt),
          onStage: (name) => { paid = true; stage(name === "funded" ? "writing" : name); },
        });
        const row = { src: result.src, ...picked.card, who, __txSignature: result.sig, __blockTime: Math.floor(Date.now() / 1000) };
        Promise.resolve().then(() => api.notify(result.sig, { src: result.src, ...picked.card, who }, api.soltubeTable)).catch(() => {});
        picked = null;
        kept("readwrite", (store) => store.clear()).catch(() => {}).then(offerResume);
        $("#stb_pick_thumb").empty().append(playIcon); $("#stb_pick_name").text("no video chosen"); $("#stb_pick_dur").text("");
        $("#stb_presets_box").addClass("hide"); $("#stb_presets").empty(); $("#stb_preset_note").text("").removeClass("warn");
        $("#stb_pick_note").removeClass("warn").text("mp4 or webm. nothing is sent and nothing is charged yet.");
        $("#stb_pick_btn").text("CHOOSE A VIDEO"); $("#stb_price_go").prop("disabled", true);
        $("#stb_name_box").addClass("hide");
        $("#stb_upload")[0].close();
        openWatch(result.sig, row, result.refunded);
        if (tab === "all") $("#stb_grid").prepend(card(row)); else loadVideos();
      } catch (e) {
        console.error("[soltube] upload paused:", e, (e && e.logs) || "");
        $("#stb_w_live").text(paid ? "// PAUSED · NOTHING IS LOST" : "// NOT STARTED · NOTHING HAS BEEN PAID");
        $("#stb_w_bar").removeClass("wait");
        $("#stb_w_left").text("");
        // an RPC failure arrives as "503 : {json}": show its status and its own message
        const raw = String((e && e.message) || e), rpc = /^(\d{3}) : (\{.*\})$/s.exec(raw);
        let why = raw;
        try { if (rpc) why = "the Solana RPC answered " + rpc[1] + ": " + JSON.parse(rpc[2]).error.message; } catch (e2) { /* not JSON after all: keep it as it came */ }
        $("#stb_w_note").text(paid
          ? "// the upload stopped: " + why + ". RETRY continues from where it stopped. your SOL stays in your session account until then."
          : "// the upload could not start: " + why + ". this attempt paid nothing. wait a moment and RETRY.");
        $("#stb_w_fail").removeClass("hide");
      }
    }

    $.extend(this, { init });
  }

  $.soltube = new SolTube();
})(jQuery);
