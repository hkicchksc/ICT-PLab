import { useEffect } from 'react'
import { LangSwitch, useI18n, type Locale } from '../i18n'

interface Section {
  heading: string
  paragraphs?: string[]
  bullets?: string[]
  steps?: string[]
}

const copy: Record<Locale, { title: string; lede: string; sections: Section[] }> = {
  en: {
    title: 'PLab',
    lede: 'A LAN show-control app. Several computers share one cue list and press GO. The machines opened as outputs play the targeted image, video, audio, web page, or Screen Mapping scene together, on one server clock.',
    sections: [
      {
        heading: 'Roles',
        bullets: [
          'Show server. One Node process. It stores the show, serves uploaded media, and is the only writer of live state.',
          'Controller. Any number of browsers on /. Shared cue list, cue editor, GO, and panic. Each operator sets a display name so the others can see who is connected.',
          'Output. Any number of browsers on /out/<output-id>, usually fullscreen on the show machines. Every machine opened on the same URL plays the same thing, so a spare laptop can mirror a screen. A Screen Mapping output is one projector: open its address the same way as a screen.',
          'Screen Mapping editor. A browser on /map (PLab favicon). It edits the projector layout for the open project and uses the same Library as the controller. Soft-edge blend gamma, greyscale stage masks, and Audition (preview on the projectors without GO) live there.',
        ],
      },
      {
        heading: 'What a cue does',
        paragraphs: [
          'A show is an ordered list. One cue is standby: the cue GO will fire. After it fires, the next cue becomes standby. Double-click a cue, or use Standby in the inspector, to move the pointer.',
          'Each cue has a name and one or more actions. An action targets one output — or, for Screen Mapping, a surface and a scene (or Library media on that surface) — and is an image, video, audio, web page, blackout, DMX, or Screen Mapping. A cue can also play or stop another cue. Play starts that cue at the same moment. Stop cuts it before this cue\'s own actions. Standby stays put.',
          'One GO applies every action in the cue at the same instant. An output the cue does not mention keeps what it is already showing.',
          'When standby changes, each involved output arms: it fetches and decodes the file, or loads the page, before GO. The controller shows which outputs are still loading or offline. GO is still allowed if a machine is late; that machine starts as soon as it can.',
          'Panic clears every output and stops sound. The standby pointer stays where it is. A machine that refreshes or rejoins receives the current look and catches up.',
          'Browsers require one click or keypress on the output page before video, audio, or fullscreen will run. The on-screen sync readout stays hidden until you press D. There are no accounts. The app is meant for a trusted LAN.',
        ],
      },
      {
        heading: 'Using a show',
        steps: [
          'Open the controller and set your name in the top bar.',
          'Add outputs (for example Video, Audio) and open each address on the machine that should play it. Click the output page once to allow audio and fullscreen. Screen Mapping editor opens /map. Saving there creates a Screen Mapping output for each projector. A Screen Mapping action picks the surface and a scene, or Library media on that surface. Audition paints the projectors without GO or moving standby.',
          'Add cues. In the inspector, add an action, pick the output and the kind, then upload a file or paste a web URL. Image, video, and audio uploads are limited to 1 GB.',
          'Select the standby cue. GO or Space fires it. Arrow keys move the selection, S sets standby, P plays the selected cue without advancing standby. Open Settings to change those shortcuts or to show and hide panels. The first of two simultaneous GO presses wins. Undo and Redo (Ctrl+Z and Ctrl+Y) step through cue, output, and library edits. GO, standby, panic, and the lock are left as they are.',
          'Panic blacks out every output and stops audio without moving standby. In Outputs, under OSC Panic & Hard stop, you can list address patterns that Panic and Hard stop send to every OSC output. Open Logs for a live view of show-server activity.',
        ],
      },
      {
        heading: 'Layout and projects',
        paragraphs: [
          'Drag the handles between the cue list, cue settings, and outputs columns to resize them. Hide on a panel collapses it; restore from the top bar or Settings. Layout and shortcuts are stored in this browser.',
          'Projects in the top bar lists every show on this server. Use a separate project for each client or venue. New project starts another cue list. Several projects can stay live at once: open a second controller and create or open another project — the first show keeps running. Output links for a non-house project include ?project=<id>; Screen Mapping uses /map/index.html?project=<id>. If you are the only controller and open another project, shared outputs follow you. For fully separate machines, use another PORT and DATA_DIR. The show name is the project name.',
          'Optional project password: in Settings → Project password, set, change, or clear a password for the open project. The server stores a scrypt hash (never the plaintext). Controllers, outputs, Screen Mapping, media, and project APIs need unlock once per browser session. Unlocking one project does not unlock another. Projects without a password stay open.',
          'Export downloads a .synclab.zip of the open project: the cue list, map.json when present, and every file in its library. Import adds that zip, or a show.json on its own, as a new project and opens it. Deleting a project removes its cues and its files. The last project stays.',
          'Each project has a Library under the outputs. Add a file there, or upload it from a cue or the Screen Mapping editor sidebar — both share the same list. Click a Library name to rename it. An image, video, or audio action — and a Screen Mapping action\'s optional media — can pick that file again.',
        ],
      },
      {
        heading: 'OSC',
        paragraphs: [
          'The show server listens for OSC on UDP 9040 unless OSC_LISTEN says otherwise. The controller shows that port. One listener serves every project. Short paths hit the house (active) project: /plab/go fires the standby cue, /plab/panic is panic, /plab/cue with a cue number, cue id, or cue name fires that cue, and so does /plab/cue/1/go. A child cue is 1.1.',
          'Target another project with /plab/<projectId>/go or /plab/project/<id-or-name>/panic (name must be one OSC path segment). Id always works; name match is exact or unique case-insensitive.',
          'Each cue can store its own address under OSC trigger. A press is no argument, true, or a number at 0.5 or more. 0 does nothing, and holding the button does not repeat. That address fires the cue and leaves standby where it is. Change standby on the cue makes the address select that cue and fire it, so standby moves on the same way GO does. Custom triggers are unique across projects when only one cue uses the address; if several share it, only the house project fires. Addresses under /plab/ are reserved.',
          'OSC is not password-gated: lighting desks and local-network show control keep working without an unlock. Browser and HTTP access to a password-protected project still require unlock.',
        ],
      },
      {
        heading: 'DMX',
        paragraphs: [
          'A DMX output sends one universe from the show server. Choose E1.31 or Art-Net on the output. E1.31 uses UDP 5568. Leave the host blank to multicast that universe, or set a host to unicast it. Art-Net uses UDP 6454 and needs a node address or a broadcast address. The universe is 1–63999 for E1.31, and 0–32767 for Art-Net.',
          'A cue action sets channel levels from 0 to 255. Channels that cue does not mention stay where they are. A fade of 0 snaps. Panic, and a finished fade-out, take every live DMX universe in this show to zero and hold it. Opening another project releases those universes.',
        ],
      },
      {
        heading: 'Where it runs',
        paragraphs: [
          'In development the controller is on port 5178. The show server, media, and WebSocket are on port 8788, and Vite proxies them. A production build serves the controller and the output pages together on 8788. The server prints LAN addresses on startup. Open those on the other machines.',
        ],
      },
    ],
  },
  'zh-Hant': {
    title: 'PLab',
    lede: '區域網路用的節目控制程式。幾台電腦共用一份提示清單，一起按 GO。開成輸出的機器會依照同一台伺服器的時鐘，一起播放指定的圖片、影片、音訊、網頁或螢幕映射場景。',
    sections: [
      {
        heading: '角色',
        bullets: [
          '節目伺服器。一個 Node 行程。它存放節目、提供上傳的媒體，也是唯一會寫入即時狀態的一方。',
          '控制台。任意數量的瀏覽器開在 /。共用提示清單、提示編輯、GO 與全黑。每位操作者設定顯示名稱，其他人就能看到誰連著。',
          '輸出。任意數量的瀏覽器開在 /out/<輸出 id>，通常在演出機器上全螢幕。同一網址的每台機器播同一件事，所以備用筆電可以鏡射一個畫面。螢幕映射輸出是一台投影機：用和畫面輸出一樣的方式開它的位址。',
          '螢幕映射編輯器。瀏覽器開在 /map（PLab 圖示）。它編輯目前專案的投影機佈局，並和控制台共用同一個媒體庫。軟邊混合 gamma、灰階舞台遮罩，以及 Audition（不按 GO、不改待命，直接在投影機預覽）都在這裡。',
        ],
      },
      {
        heading: '提示做什麼',
        paragraphs: [
          '節目是一份有順序的清單。其中一個提示是待命：GO 會發射它。發射之後，下一個提示變成待命。在提示上雙擊，或在檢視器按「設為待命」，可以移動這個指標。',
          '每個提示有名稱，以及一個或多個動作。動作指向一個輸出；螢幕映射則指定表面和場景（或該表面上的媒體庫檔案），可以是圖片、影片、音訊、網頁、黑場、DMX 或螢幕映射。提示也可以播放或停止另一個提示。播放會在同一時刻啟動那個提示。停止會在這個提示自己的動作之前切斷它。待命留在原位。',
          '一次 GO 會在同一瞬間套用提示裡的每個動作。這個提示沒有提到的輸出，維持它已經在顯示的內容。',
          '待命改變時，相關的輸出會先預備：在 GO 之前抓取並解碼檔案，或載入網頁。控制台會顯示哪些輸出還在載入或離線。機器來不及也仍然可以按 GO；那台機器準備好就立刻開始。',
          '全黑會清空每個輸出並停止聲音。待命指標留在原位。重新整理或重新加入的機器會收到目前的畫面並追趕上來。',
          '瀏覽器必須在輸出頁面按一下或按一個鍵，影片、音訊或全螢幕才會跑。畫面上的同步讀數預設隱藏，按 D 才會顯示。沒有帳號。這個程式是給可信任的區域網路用的。',
        ],
      },
      {
        heading: '使用一個節目',
        steps: [
          '開啟控制台，在上方列設定你的名稱。',
          '新增輸出（例如影片、音訊），在應該播放的機器上開啟每個位址。在輸出頁面按一下，允許聲音與全螢幕。螢幕映射編輯器開在 /map。在那裡儲存會為每台投影機建立螢幕映射輸出。螢幕映射動作選擇表面和場景，或該表面上的媒體庫檔案。Audition 會在投影機上預覽，不按 GO、也不移動待命。',
          '新增提示。在檢視器新增動作，選擇輸出和種類，然後上傳檔案或貼上網頁網址。圖片、影片和音訊的上傳上限是 1 GB。',
          '選好待命提示。GO 或空白鍵會發射它。方向鍵移動選取，S 設為待命，P 播放選取的提示但不推進待命。開啟「設定」可改這些快捷鍵，或顯示、隱藏面板。兩次 GO 同時按下時，先到的那次生效。復原與重做（Ctrl+Z 與 Ctrl+Y）會逐步回到提示、輸出和媒體庫的編輯。GO、待命、全黑和鎖定不會被復原。',
          '全黑會讓每個輸出變黑並停止音訊，但不移動待命。在「輸出」的「OSC 全黑與硬停」可以列出全黑和硬停要送給每個 OSC 輸出的位址樣式。開啟「紀錄」可看節目伺服器的即時活動。',
        ],
      },
      {
        heading: '版面與專案',
        paragraphs: [
          '拖曳提示清單、提示設定和輸出欄之間的把手可調整寬度。面板上的「隱藏」會把它收起來；從上方列或「設定」可以叫回來。版面和快捷鍵存在這個瀏覽器裡。',
          '上方列的「專案」列出這台伺服器上的每個節目。每個客戶或場地用各自的專案。「新增專案」會開始另一份提示清單。多個專案可以同時在線：再開一個控制台並建立或開啟另一個專案，第一場會繼續跑。非主場專案的輸出連結帶 ?project=<id>；螢幕映射用 /map/index.html?project=<id>。若只有一個控制台再開另一個專案，共用輸出會跟著切。要完全分開的機器可用另一個 PORT 與 DATA_DIR。節目名稱就是專案名稱。',
          '選用專案密碼：在「設定 → 專案密碼」可設定、變更或清除目前專案的密碼。伺服器只存 scrypt 雜湊（不會存明文）。控制台、輸出、螢幕映射、媒體與專案 API 在每個瀏覽器工作階段只需解鎖一次。解鎖 A 不會解鎖 B。沒有密碼的專案維持開放。',
          '匯出會下載目前專案的 .synclab.zip：提示清單、若有則含 map.json，以及媒體庫裡的每個檔案。匯入會把那個 zip，或單獨一份 show.json，加成新專案並開啟它。刪除專案會移除它的提示和檔案。最後一個專案會留著。',
          '每個專案在輸出下方有媒體庫。在那裡加檔案，或從提示或螢幕映射編輯器側欄上傳——兩邊共用同一份清單。點媒體庫名稱可以重新命名。圖片、影片或音訊動作，以及螢幕映射動作的選用媒體，之後可以再選同一個檔案。',
        ],
      },
      {
        heading: 'OSC',
        paragraphs: [
          '節目伺服器在 UDP 9040 接聽 OSC，除非 OSC_LISTEN 另有指定。控制台會顯示那個埠。一個接聽服務所有專案。短路徑打到主場（作用中）專案：/plab/go 發射待命提示，/plab/panic 是全黑，/plab/cue 加上提示編號、提示 id 或提示名稱會發射那個提示，/plab/cue/1/go 也一樣。子提示是 1.1。',
          '要打其他專案可用 /plab/<projectId>/go，或 /plab/project/<id-or-name>/panic（名稱必須是單一 OSC 路徑段）。id 一定可用；名稱是精確相符，或唯一的不分大小寫相符。',
          '每個提示可以在「OSC 觸發」存自己的位址。按下是沒有參數、true，或大於等於 0.5 的數字。0 不會動作，按住按鈕也不會重複。那個位址會發射提示，並把待命留在原位。提示上的「改為待命」會讓這個位址選中並發射該提示，待命就會像 GO 一樣往下移。自訂觸發在所有專案中唯一時會打到那個專案；若多個專案共用同一位址，只有主場專案會發射。/plab/ 底下的位址保留給節目指令。',
          'OSC 不受密碼限制：燈光台與區域網路的節目控制不需每次解鎖。有密碼保護的專案，瀏覽器與 HTTP 存取仍需解鎖。',
        ],
      },
      {
        heading: 'DMX',
        paragraphs: [
          'DMX 輸出由節目伺服器送出一個宇宙。在輸出上選擇 E1.31 或 Art-Net。E1.31 使用 UDP 5568。主機留空會對那個宇宙多播，填了主機則單播。Art-Net 使用 UDP 6454，需要節點位址或廣播位址。宇宙在 E1.31 是 1 到 63999，在 Art-Net 是 0 到 32767。',
          '提示動作設定通道數值，從 0 到 255。這個提示沒有提到的通道維持原位。淡變時間 0 會立刻跳到新數值。全黑，以及淡出完成，會把這個節目正在送的每個 DMX 宇宙降到 0 並保持。開啟另一個專案會放開那些宇宙。',
        ],
      },
      {
        heading: '它跑在哪裡',
        paragraphs: [
          '開發時控制台在連接埠 5178。節目伺服器、媒體和 WebSocket 在 8788，由 Vite 代理。正式建置會把控制台和輸出頁面一起放在 8788。伺服器啟動時會印出區域網路位址。其他機器開那些位址即可。',
        ],
      },
    ],
  },
}

export function ReadmeApp() {
  const { locale } = useI18n()
  const page = copy[locale]

  useEffect(() => {
    document.title = locale === 'zh-Hant' ? '說明 · PLab' : 'Guide · PLab'
  }, [locale])

  return (
    <div className="readme-app">
      <header className="logs-top">
        <div className="brand">
          <img className="mark" src="/favicon.svg" alt="" />
          <a className="word word-link" href="/">
            PLab
          </a>
          <strong>{locale === 'zh-Hant' ? '說明' : 'Guide'}</strong>
        </div>
        <div className="logs-tools">
          <LangSwitch />
          <a className="text-btn" href="/logs">
            {locale === 'zh-Hant' ? '紀錄' : 'Logs'}
          </a>
          <a className="text-btn" href="/">
            {locale === 'zh-Hant' ? '控制台' : 'Controller'}
          </a>
        </div>
      </header>
      <article className="readme-body">
        <h1>{page.title}</h1>
        <p className="lede">{page.lede}</p>
        {page.sections.map((section) => (
          <section key={section.heading}>
            <h2>{section.heading}</h2>
            {section.paragraphs?.map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
            {section.bullets && (
              <ul>
                {section.bullets.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
            {section.steps && (
              <ol>
                {section.steps.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ol>
            )}
          </section>
        ))}
      </article>
    </div>
  )
}
