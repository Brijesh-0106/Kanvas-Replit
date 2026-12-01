import { PanelRightClose, PanelRightOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { AiOutlineLoading3Quarters } from "react-icons/ai";
import { FaArrowUp } from "react-icons/fa";
import { HiOutlineChatBubbleLeftRight } from "react-icons/hi2";
import { IoHome } from "react-icons/io5";
import { useLocation, useNavigate } from "react-router-dom";
import "../App.css";
import { MarkdownRenderer } from "./MarkdownRenderer";

export interface ConversationProps {
  isAi?: boolean;
  msg?: string;
  createdAt?: string;
}
export interface chatProps {
  _id?: string;
  userInput: string;
  userId?: string;
}

export default function Project() {
  const [msgList, setMsgList] = useState<ConversationProps[]>([]);
  const [isAIResReady, setIsAIResReady] = useState<boolean>(true);
  const [nochat, setNoChat] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(false);

  const { watch, reset, register, handleSubmit } = useForm<chatProps>({
    defaultValues: { userInput: "" },
  });
  const userChat = watch("userInput");
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const uri = useLocation();
  const nav = useNavigate();

  const queryParams = new URLSearchParams(uri.search);
  const projectId = queryParams.get("projectId") || "";
  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  const stateVal = uri.state;
  const publicDnsName =
    typeof stateVal === "string" ? stateVal : (stateVal?.publicDnsName ?? "");
  const projectName =
    typeof stateVal === "string" ? "" : (stateVal?.projectName ?? "");
  const isAI = typeof stateVal === "boolean" ? false : (stateVal?.isAI ?? "");
  const instanceId =
    typeof stateVal === "string" ? "" : (stateVal?.instanceId ?? "");
  console.log(publicDnsName);
  useEffect(() => {
    console.log("entered");
    const fetchChatHistory = async () => {
      const chatRes = await fetch(
        `${import.meta.env.VITE_BACKEND_URL}/chat-history/${projectId}`,
        {
          headers: {
            token: localStorage.getItem("token") || "",
          },
          method: "GET",
        },
      );
      const data = await chatRes.json();
      setMsgList(data.messages);
      if (!msgList.length) setNoChat(() => true);
      // scrollToBottom();
    };
    fetchChatHistory();
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [msgList]); // Scroll whenever msgList changes

  // Extract the "text" field from a partial Workspace JSON stream so raw JSON isn't shown while streaming
  const extractStreamDisplay = (raw: string): string => {
    const trimmed = raw.trimStart();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("```")) {
      return raw;
    }
    const match = /"text"\s*:\s*"/.exec(trimmed);
    if (!match) return "Thinking...";
    let out = "";
    let escaped = false;
    for (let i = match.index + match[0].length; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (escaped) {
        if (ch === "n") out += "\n";
        else if (ch === "t") out += "\t";
        else if (ch === "r") out += "\r";
        else out += ch;
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        break;
      } else {
        out += ch;
      }
    }
    return out || "Generating workspace...";
  };

  const sendChat = async () => {
    const userText = userChat;
    reset();
    if (!userText || userText.trim() === "") return; // Guard clause
    setIsAIResReady(() => false);
    setIsLoading(() => true);
    const newMessage: ConversationProps = {
      isAi: false, //assitant or user
      msg: userText.trim(),
      createdAt: new Date().toLocaleString(),
    };
    setMsgList((prevMsgList) => [...prevMsgList, newMessage]);
    setNoChat(() => false);

    try {
      const chatRes = await fetch(
        `${import.meta.env.VITE_BACKEND_URL}/send-message`,
        {
          headers: {
            token: localStorage.getItem("token") || "",
            "Content-Type": "application/json", // ✅ Critical
          },
          method: "POST",
          body: JSON.stringify({
            msg: userText,
            projectId: projectId,
          }),
        },
      );

      const contentType = chatRes.headers.get("content-type") || "";
      if (!contentType.includes("text/event-stream") || !chatRes.body) {
        const res = await chatRes.json();
        const newAIMessage: ConversationProps = {
          isAi: true,
          msg: res.aiMsg.msg,
          createdAt: res.aiMsg.createdAt,
        };
        setMsgList((prevMsgList) => [...prevMsgList, newAIMessage]);
        return;
      }

      const reader = chatRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let rawStream = "";
      let hasAddedBubble = false;

      const upsertAiBubble = (msgText: string, createdAt?: string) => {
        if (!hasAddedBubble) {
          hasAddedBubble = true;
          setIsAIResReady(() => true);
          setMsgList((prev) => [
            ...prev,
            { isAi: true, msg: msgText, createdAt: createdAt || new Date().toLocaleString() },
          ]);
        } else {
          setMsgList((prev) => {
            const updated = [...prev];
            const last = updated[updated.length - 1];
            updated[updated.length - 1] = {
              ...last,
              msg: msgText,
              ...(createdAt ? { createdAt } : {}),
            };
            return updated;
          });
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || "";

        for (const event of events) {
          const dataLine = event
            .split(/\r?\n/)
            .find((l) => l.startsWith("data: "));
          if (!dataLine) continue;

          const payload = JSON.parse(dataLine.slice(6));

          if (payload.type === "chunk") {
            rawStream += payload.token;
            const displayMsg = extractStreamDisplay(rawStream);
            if (displayMsg.trim()) {
              upsertAiBubble(displayMsg);
            }
          } else if (payload.type === "done" && payload.aiMsg) {
            upsertAiBubble(payload.aiMsg.msg, payload.aiMsg.createdAt);
          } else if (payload.type === "error") {
            upsertAiBubble(payload.message || "Something went wrong.");
          }
        }
      }
    } finally {
      setIsAIResReady(() => true);
      setIsLoading(() => false);
    }
  };
  useEffect(() => {
    if (!instanceId) return;
    const heartBeat = setInterval(() => {
      fetch(`${import.meta.env.VITE_BACKEND_URL}/heartBeat/${instanceId}`, {
        headers: {
          token: (localStorage.getItem("token") as string) ?? "",
        },
      })
        .then((res) => {
          if (res.status === 404) {
            clearInterval(heartBeat);
          }
        })
        .catch(() => { });
    }, 1000 * 30);
    return () => clearInterval(heartBeat);
  }, [projectId]);

  function navDashboard() {
    nav("/dashboard");
  }

  const [loaded, setLoaded] = useState(false);
  const [showAISidebar, setShowAISidebar] = useState(true);
  return (
    <>
      <div className="h-screen w-screen bg-gray-950 relative">
        {/* Loader — shown until iframe fires onLoad */}
        {!loaded && (
          <div className="absolute inset-0 bg-gray-950 flex flex-col items-center justify-center gap-4 z-10">
            {/* Spinner */}
            <div className="w-10 h-10 border-2 border-gray-700 border-t-blue-500 rounded-full animate-spin" />

            {/* Logo */}
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 bg-zinc-800 border border-zinc-700 rounded-md flex items-center justify-center">
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                  <rect
                    x="1"
                    y="1"
                    width="5"
                    height="5"
                    rx="1"
                    fill="#e4e4e7"
                  />
                  <rect
                    x="8"
                    y="1"
                    width="5"
                    height="5"
                    rx="1"
                    fill="#e4e4e7"
                    opacity="0.4"
                  />
                  <rect
                    x="1"
                    y="8"
                    width="5"
                    height="5"
                    rx="1"
                    fill="#e4e4e7"
                    opacity="0.4"
                  />
                  <rect
                    x="8"
                    y="8"
                    width="5"
                    height="5"
                    rx="1"
                    fill="#e4e4e7"
                  />
                </svg>
              </div>
              <span className="text-base font-semibold tracking-tight text-amber-700">
                Kanvas
              </span>
            </div>

            <p className="text-gray-400 text-sm">
              Setting up workspace{" "}
              <span className="text-amber-700">
                {projectName ? `${projectName}` : ""}
              </span>
            </p>
          </div>
        )}
        {/* {loaded && ( */}
        <div className="flex flex-col h-screen w-screen">
          {/* Topbar — fixed 36px */}
          <div className="text-[#c3c2b7] h-12 px-8 border-[#c3c2b7]/10 border-b bg-[#2c2c2a] flex items-center justify-between flex-shrink-0">
            <div className="flex items-center gap-4">
              <div
                onClick={navDashboard}
                className="flex items-center gap-2 cursor-pointer group/brand"
              >
                <div className="w-7 h-7 bg-zinc-800 border border-zinc-700 rounded-md flex items-center justify-center">
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <rect
                      x="1"
                      y="1"
                      width="5"
                      height="5"
                      rx="1"
                      fill="#e4e4e7"
                    />
                    <rect
                      x="8"
                      y="1"
                      width="5"
                      height="5"
                      rx="1"
                      fill="#e4e4e7"
                      opacity="0.4"
                    />
                    <rect
                      x="1"
                      y="8"
                      width="5"
                      height="5"
                      rx="1"
                      fill="#e4e4e7"
                      opacity="0.4"
                    />
                    <rect
                      x="8"
                      y="8"
                      width="5"
                      height="5"
                      rx="1"
                      fill="#e4e4e7"
                    />
                  </svg>
                </div>
                <span className="text-base font-semibold tracking-tight text-amber-700">
                  Kanvas
                </span>
              </div>
              <div className="h-6 w-[1px] bg-[#c3c2b7]/25" />
              <div className="flex flex-col pl-1">
                <span className="text-[9px] text-gray-500 font-bold uppercase tracking-wider select-none leading-none mb-1">
                  Active Workspace
                </span>
                <div className="flex items-center gap-2">
                  <span className="text-amber-700 text-sm font-extrabold tracking-wide leading-none">
                    {projectName || "Untitled"}
                  </span>
                </div>
              </div>
            </div>
            <div className="rightSideNav text-[#c3c2b7] text-xl flex gap-4 cursor-pointer items-center">
              {isAI && (
                <button
                  id="toggle-ai-sidebar"
                  onClick={() => setShowAISidebar((prev) => !prev)}
                  title={showAISidebar ? "Hide AI Sidebar" : "Show AI Sidebar"}
                  className="flex items-center gap-1.5 text-sm px-2.5 py-1 rounded-md bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-[#c3c2b7] transition-all duration-200"
                >
                  {showAISidebar ? (
                    <PanelRightClose size={16} />
                  ) : (
                    <PanelRightOpen size={16} />
                  )}
                  <span className="text-xs font-medium">
                    {showAISidebar ? "Hide AI" : "Show AI"}
                  </span>
                </button>
              )}
              <IoHome onClick={navDashboard} />
            </div>
          </div>

          {/* Below topbar — takes remaining height */}
          <div className="flex flex-1 p-3 bg-[#1f1f1e]">
            {/* Left sidebar — fixed 36px wide */}

            {/* iframe — fills rest */}
            {!isAI && (
              <div className="w-full h-full">
                <iframe
                  width="100%"
                  height="100%"
                  onLoad={() => setTimeout(() => setLoaded(true), 3500)}
                  className={`transition-opacity duration-500 ${loaded ? "opacity-100" : "opacity-0"}`}
                  src={`https://ws-${instanceId}.kanvas.advertises.co.in/?folder=/tmp/kanvas`}
                // src={`http://${publicDnsName}:8080/?folder=/tmp/kanvas`}
                />
              </div>
            )}
            {isAI && (
              <div className="flex w-full gap-3 transition-all duration-300">
                <div
                  className={`h-full shrink-0 bg-[#181818] p-3 rounded-lg transition-all duration-300 ${showAISidebar ? "w-4/6" : "w-full"}`}
                >
                  <iframe
                    width="100%"
                    height="100%"
                    onLoad={() => setTimeout(() => setLoaded(true), 3500)}
                    className={`transition-opacity duration-500 ${loaded ? "opacity-100" : "opacity-0"}`}
                    src={`https://ws-${instanceId}.kanvas.advertises.co.in/?folder=/tmp/kanvas`}
                  // src={`http://${publicDnsName}:8080/?folder=/tmp/kanvas`}
                  />
                </div>
                {showAISidebar && (
                  <div className="w-2/6 max-w-2/6 relative h-full p-2 border bg-[#181818] rounded-lg animate-in slide-in-from-right-4 duration-300">
                    <div className="topbar justify-center text-[#c3c2b7] border-[#c3c2b7]/10 border-b-2 pb-2">
                      <div className="flex gap-1 justify-center items-center">
                        <div className="w-7 h-7 bg-zinc-800 border border-zinc-700 rounded-md flex items-center justify-center">
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 14 14"
                            fill="none"
                          >
                            <rect
                              x="1"
                              y="1"
                              width="5"
                              height="5"
                              rx="1"
                              fill="#e4e4e7"
                            />
                            <rect
                              x="8"
                              y="1"
                              width="5"
                              height="5"
                              rx="1"
                              fill="#e4e4e7"
                              opacity="0.4"
                            />
                            <rect
                              x="1"
                              y="8"
                              width="5"
                              height="5"
                              rx="1"
                              fill="#e4e4e7"
                              opacity="0.4"
                            />
                            <rect
                              x="8"
                              y="8"
                              width="5"
                              height="5"
                              rx="1"
                              fill="#e4e4e7"
                            />
                          </svg>
                        </div>
                        <span className="text-base font-semibold tracking-tight text-amber-700">
                          Kanvas
                        </span>
                      </div>
                    </div>
                    <div
                      id="message-container"
                      style={{ height: "calc(100vh - 250px)" }}
                      className="w-full h-sceen overflow-y-auto  max-md:px-2 mb-28"
                    >
                      {!msgList.length && nochat && (
                        <div className="flex mt-42 gap-4 flex-col justify-center items-center">
                          <div className="empty-cards-desc text-zinc-900 dark:text-white">
                            <div className="text-amber-700 text-md text-center">
                              Welcome to Kanvas
                            </div>
                            <div className="text-center mt-3 text-zinc-600 text-sm dark:text-[#a9a9a9] max-md:text-sm">
                              Chat with Your personal coding Agent
                            </div>
                          </div>
                          <div className="empty-cards-boxes">
                            <button className="px-3 py-1 bg-primary/20 text-primary text-sm bg-amber-700  rounded flex items-center gap-1 text-white transition-colors">
                              <HiOutlineChatBubbleLeftRight size={16} />
                              Start Chatting
                            </button>
                          </div>
                        </div>
                      )}
                      {msgList.length > 0 &&
                        msgList.map((msg: ConversationProps, ind) => (
                          <>
                            {msg.isAi == false ? (
                              // FOR USER MESSAGE
                              <>
                                <div
                                  key={ind}
                                  className="mt-6 w-fit flex items-center ml-auto"
                                >
                                  <div className="rounded-lg max-w-lg p-2 w-fit bg-[#212121] text-[#c3c2b7] text-sm bg-primary shadow-md">
                                    {msg.msg}
                                  </div>
                                  {/* <div className="text-zinc-900 dark:text-white ml-2">
                                  <img
                                    src={userPicture}
                                    alt="User Profile"
                                    className="w-8 h-8 rounded-full"
                                  />
                                </div> */}
                                </div>
                                <div className="text-zinc-500 dark:text-[#a9a9a9] ml-auto  text-[10px] mb-6 text-right">
                                  {msg.createdAt}
                                </div>
                              </>
                            ) : (
                              // FOR AI MESSAGE
                              <>
                                <div className="my-12">
                                  <div className="flex items-center ">
                                    <div className="mr-2 flex items-center justify-center">
                                      <div className="w-7 h-7 bg-zinc-800 border border-zinc-700 rounded-md flex items-center justify-center">
                                        <svg
                                          width="14"
                                          height="14"
                                          viewBox="0 0 14 14"
                                          fill="none"
                                        >
                                          <rect
                                            x="1"
                                            y="1"
                                            width="5"
                                            height="5"
                                            rx="1"
                                            fill="#e4e4e7"
                                          />
                                          <rect
                                            x="8"
                                            y="1"
                                            width="5"
                                            height="5"
                                            rx="1"
                                            fill="#e4e4e7"
                                            opacity="0.4"
                                          />
                                          <rect
                                            x="1"
                                            y="8"
                                            width="5"
                                            height="5"
                                            rx="1"
                                            fill="#e4e4e7"
                                            opacity="0.4"
                                          />
                                          <rect
                                            x="8"
                                            y="8"
                                            width="5"
                                            height="5"
                                            rx="1"
                                            fill="#e4e4e7"
                                          />
                                        </svg>
                                      </div>
                                    </div>
                                    <div
                                      key={ind}
                                      style={{ maxWidth: "calc(100% - 50px)" }}
                                      className="rounded-lg text-[#c3c2b7] text-sm w-full bg-[#1e1e1e] border border-zinc-800 shadow-sm p-4 overflow-x-auto"
                                    >
                                      <MarkdownRenderer content={msg.msg!} />
                                    </div>
                                  </div>
                                </div>
                                {/* {JSON.stringify(msg.sourceIds)} */}
                              </>
                            )}
                          </>
                        ))}
                      {!isAIResReady && (
                        <>
                          <div className="flex gap-1 px-2 py-1  border border-zinc-200 dark:border-transparent rounded-lg w-fit items-center shadow-sm">
                            <div
                              className="w-2 h-2 mt-1 bg-amber-700 rounded-full animate-bounce"
                              style={{ animationDelay: "0ms" }}
                            ></div>
                            <div
                              className="w-2 h-2 mt-1 bg-amber-700 rounded-full animate-bounce"
                              style={{ animationDelay: "150ms" }}
                            ></div>
                            <div
                              className="w-2 h-2 mt-1 bg-amber-700 rounded-full animate-bounce"
                              style={{ animationDelay: "300ms" }}
                            ></div>
                          </div>
                        </>
                      )}
                      <div ref={messagesEndRef} />
                    </div>
                    <form onSubmit={handleSubmit(sendChat)} className="flex">
                      <div className="bottom-chat-box absolute w-full bottom-0 right-0">
                        <div className="relative p-2">
                          <div className="flex rounded-lg text-[#c3c2b7] p-1 bottom-1 min-h-20 gap-1 justify-between border-[#c3c2b7]/10 border-2">
                            <textarea
                              rows={3}
                              {...register("userInput", {})}
                              placeholder={`${isLoading ? "Processing..." : "@kanvas to talk AI..."}`}
                              className="focus:outline-none focus:ring-0 w-9/10 text-sm p-2"
                            />
                            <div className="relative w-1/10">
                              {isLoading && (
                                <button
                                  type="submit"
                                  disabled={true}
                                  className="cursor-pointer mt-2 bg-zinc-200 dark:bg-zinc-700 right-4 top-2 rounded-lg p-1"
                                >
                                  <AiOutlineLoading3Quarters
                                    size={20}
                                    className="text-zinc-400 dark:text-zinc-500 animate-spin"
                                  />
                                </button>
                              )}
                              {!isLoading &&
                                (userChat !== "" ? (
                                  <button className="">
                                    <span className="absolute bottom-1 bg-amber-700 hover:bg-amber-800 rounded-lg p-1.5 cursor-pointer left-1">
                                      <FaArrowUp className="text-white" />
                                    </span>
                                  </button>
                                ) : (
                                  <button className="">
                                    <span className="absolute bottom-1 bg-zinc-200 dark:bg-zinc-700 rounded-lg p-1.5 cursor-pointer left-1">
                                      <FaArrowUp className="text-white dark:text-zinc-500" />
                                    </span>
                                  </button>
                                ))}
                            </div>
                          </div>
                          {/* <input type="text"></input> */}
                        </div>
                      </div>
                    </form>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        {/* )} */}
      </div>
    </>
  );
}
