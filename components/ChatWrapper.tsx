
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { GoogleGenAI, LiveServerMessage, Modality, Type } from '@google/genai';

// --- Helpers de Audio y Codificación ---
function encode(bytes: Uint8Array) {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decode(base64: string) {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

async function decodeAudioData(
  data: Uint8Array,
  ctx: AudioContext,
  sampleRate: number,
  numChannels: number,
): Promise<AudioBuffer> {
  const dataInt16 = new Int16Array(data.buffer);
  const frameCount = dataInt16.length / numChannels;
  const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);

  for (let channel = 0; channel < numChannels; channel++) {
    const channelData = buffer.getChannelData(channel);
    for (let i = 0; i < frameCount; i++) {
      channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
    }
  }
  return buffer;
}

const ChatWrapper: React.FC = () => {
  const [loading, setLoading] = useState(true);
  const [isVoiceActive, setIsVoiceActive] = useState(false);
  const [transcription, setTranscription] = useState('');
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [generatedImage, setGeneratedImage] = useState<string | null>(null);
  const [isGeneratingImage, setIsGeneratingImage] = useState(false);

  const botpressUrl = "https://cdn.botpress.cloud/webchat/v3.5/shareable.html?configUrl=https://files.bpcontent.cloud/2025/10/27/17/20251027171826-1586UDT7.json";

  const audioContextInRef = useRef<AudioContext | null>(null);
  const audioContextOutRef = useRef<AudioContext | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const micStreamRef = useRef<MediaStream | null>(null);
  const isConnectingRef = useRef(false);
  const sessionActiveRef = useRef(false);

  const cleanupHardware = useCallback(async () => {
    sessionActiveRef.current = false;
    isConnectingRef.current = false;
    
    sourcesRef.current.forEach(s => { try { s.stop(); } catch(e) {} });
    sourcesRef.current.clear();

    if (scriptProcessorRef.current) {
      scriptProcessorRef.current.disconnect();
      scriptProcessorRef.current = null;
    }

    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach(track => track.stop());
      micStreamRef.current = null;
    }

    if (audioContextInRef.current && audioContextInRef.current.state !== 'closed') {
      await audioContextInRef.current.close();
    }
    if (audioContextOutRef.current && audioContextOutRef.current.state !== 'closed') {
      await audioContextOutRef.current.close();
    }
    
    audioContextInRef.current = null;
    audioContextOutRef.current = null;
  }, []);

  const stopAssistant = useCallback(async () => {
    await cleanupHardware();
    setIsVoiceActive(false);
    setTranscription('');
    setIsSpeaking(false);
    setGeneratedImage(null);
    setIsGeneratingImage(false);
  }, [cleanupHardware]);

  const handleGenerateImage = async (prompt: string) => {
    setIsGeneratingImage(true);
    try {
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash-image',
        contents: { parts: [{ text: prompt }] },
        config: { imageConfig: { aspectRatio: "1:1" } }
      });

      for (const part of response.candidates[0].content.parts) {
        if (part.inlineData) {
          const imageUrl = `data:image/png;base64,${part.inlineData.data}`;
          setGeneratedImage(imageUrl);
          break;
        }
      }
    } catch (error) {
      console.error("Error generating image:", error);
    } finally {
      setIsGeneratingImage(false);
    }
    return "Image generated successfully";
  };

  const startAssistant = async () => {
    if (isVoiceActive || isConnectingRef.current) return;
    isConnectingRef.current = true;

    try {
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;

      const audioIn = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      const audioOut = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
      
      await audioIn.resume();
      await audioOut.resume();
      
      audioContextInRef.current = audioIn;
      audioContextOutRef.current = audioOut;

      const sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-12-2025',
        callbacks: {
          onopen: () => {
            setIsVoiceActive(true);
            isConnectingRef.current = false;
            sessionActiveRef.current = true;

            const source = audioIn.createMediaStreamSource(stream);
            const scriptProcessor = audioIn.createScriptProcessor(4096, 1, 1);
            scriptProcessorRef.current = scriptProcessor;
            
            scriptProcessor.onaudioprocess = (e) => {
              if (!sessionActiveRef.current) return;
              const inputData = e.inputBuffer.getChannelData(0);
              const int16 = new Int16Array(inputData.length);
              for (let i = 0; i < inputData.length; i++) int16[i] = inputData[i] * 32768;
              
              sessionPromise.then(session => {
                session.sendRealtimeInput({ 
                  media: { 
                    data: encode(new Uint8Array(int16.buffer)), 
                    mimeType: 'audio/pcm;rate=16000' 
                  } 
                });
              }).catch(() => {});
            };
            
            source.connect(scriptProcessor);
            scriptProcessor.connect(audioIn.destination);
          },
          onmessage: async (message: LiveServerMessage) => {
            // Manejo de Function Calling para Imágenes
            if (message.toolCall) {
              for (const fc of message.toolCall.functionCalls) {
                if (fc.name === 'generate_image') {
                  const result = await handleGenerateImage(fc.args.prompt as string);
                  sessionPromise.then(session => {
                    session.sendToolResponse({
                      functionResponses: { id: fc.id, name: fc.name, response: { result: result } }
                    });
                  });
                }
              }
            }

            if (message.serverContent?.outputTranscription) {
              setTranscription(prev => prev + message.serverContent!.outputTranscription!.text);
              setIsSpeaking(true);
            }

            if (message.serverContent?.turnComplete) {
              setIsSpeaking(false);
              setTimeout(() => {
                if (!sessionActiveRef.current) return;
                setTranscription('');
              }, 4000);
            }

            const base64Audio = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (base64Audio && audioOut) {
              nextStartTimeRef.current = Math.max(nextStartTimeRef.current, audioOut.currentTime);
              const buffer = await decodeAudioData(decode(base64Audio), audioOut, 24000, 1);
              const source = audioOut.createBufferSource();
              source.buffer = buffer;
              source.connect(audioOut.destination);
              source.onended = () => sourcesRef.current.delete(source);
              source.start(nextStartTimeRef.current);
              nextStartTimeRef.current += buffer.duration;
              sourcesRef.current.add(source);
            }

            if (message.serverContent?.interrupted) {
              sourcesRef.current.forEach(s => { try { s.stop(); } catch(e) {} });
              sourcesRef.current.clear();
              nextStartTimeRef.current = 0;
              setIsSpeaking(false);
            }
          },
          onerror: (e) => { 
            console.error('FEX Error:', e);
            if (sessionActiveRef.current) stopAssistant();
          },
          onclose: (e) => {
            if (sessionActiveRef.current) stopAssistant();
          },
        },
        config: {
          responseModalities: [Modality.AUDIO],
          tools: [
            { googleSearch: {} },
            {
              functionDeclarations: [{
                name: 'generate_image',
                parameters: {
                  type: Type.OBJECT,
                  description: 'Genera una imagen basada en una descripción visual detallada proporcionada por el usuario.',
                  properties: {
                    prompt: { type: Type.STRING, description: 'La descripción de la imagen a generar.' }
                  },
                  required: ['prompt']
                }
              }]
            }
          ],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
          systemInstruction: 'Tu nombre es FEX. Eres el asistente premium de FEXMAX AI. Puedes generar imágenes usando la herramienta generate_image cuando el usuario lo pida. El micrófono debe estar siempre activo. Responde breve y elegante. Saludo: "Hola Soy FEX, ¿que necesitas?".',
          outputAudioTranscription: {},
        }
      });
    } catch (err) {
      console.error('FEX Initialization Failed:', err);
      isConnectingRef.current = false;
      stopAssistant();
    }
  };

  useEffect(() => {
    return () => { cleanupHardware(); };
  }, [cleanupHardware]);

  return (
    <div className="w-full h-full relative bg-[#05070a] flex flex-col font-sans overflow-hidden">
      {/* Header */}
      <header className="absolute top-0 left-0 right-0 h-16 flex items-center px-10 z-30 pointer-events-none">
        <div className="flex items-center gap-3">
          <div className="w-1 h-1 rounded-full bg-white/20"></div>
          <span className="text-white/20 font-medium tracking-[0.7em] text-[9px] uppercase">FEXMAX AI</span>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 w-full relative">
        {loading && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#05070a]">
            <div className="w-6 h-6 border-t-2 border-white/20 rounded-full animate-spin"></div>
          </div>
        )}
        <iframe
          src={botpressUrl}
          className="w-full h-full border-none"
          onLoad={() => setLoading(false)}
          allow="microphone; camera; geolocation"
        />
      </main>

      {/* Manual Trigger Button */}
      {!isVoiceActive && !isConnectingRef.current && (
        <div className="absolute bottom-10 right-10 z-50">
          <button
            onClick={() => startAssistant()}
            className="group relative flex items-center justify-center w-16 h-16 rounded-full bg-white shadow-[0_0_40px_rgba(255,255,255,0.1)] transition-all duration-500 hover:scale-105 active:scale-95"
          >
            <div className="absolute -inset-3 bg-white/5 rounded-full blur-2xl opacity-0 group-hover:opacity-100 transition-opacity"></div>
            <svg className="w-8 h-8 text-black" fill="currentColor" viewBox="0 0 24 24">
              <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z" />
              <path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z" />
            </svg>
          </button>
        </div>
      )}

      {/* FEX Assistant Panel - Premium Image Generation Support */}
      <div className={`fixed bottom-0 left-0 right-0 z-[100] transition-all duration-700 ease-[cubic-bezier(0.2,1,0.2,1)] transform ${isVoiceActive ? 'translate-y-0 opacity-100' : 'translate-y-full opacity-0'}`}>
        <div className="w-full max-w-lg mx-auto px-4 pb-8">
          <div className="relative bg-black border border-white/10 rounded-[2.5rem] p-6 shadow-[0_-30px_100px_rgba(0,0,0,1)] flex flex-col items-center overflow-hidden">
            
            {/* Status Indicators */}
            <div className="absolute top-5 left-8 flex items-center gap-3 opacity-40">
              <div className="flex items-center gap-1.5">
                <div className="w-1 h-1 rounded-full bg-red-600 animate-pulse"></div>
                <span className="text-[7px] font-black tracking-widest text-white uppercase">LIVE</span>
              </div>
              <div className="w-[1px] h-2 bg-white/20"></div>
              <span className="text-[7px] font-bold tracking-[0.2em] text-white/50 uppercase">MIC ACTIVE</span>
            </div>

            {/* Close Button */}
            <button onClick={() => stopAssistant()} className="absolute top-5 right-7 p-2 rounded-full hover:bg-white/5 text-white/20 hover:text-white/60 transition-all">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M6 18L18 6M6 6l12 12" /></svg>
            </button>

            {/* Content Area */}
            <div className="w-full flex flex-col items-center gap-6 mt-2">
              
              {/* Image Preview Area (OK Google Style) */}
              {(generatedImage || isGeneratingImage) && (
                <div className="w-full animate-in fade-in zoom-in duration-500 max-w-xs aspect-square rounded-2xl bg-white/5 overflow-hidden relative border border-white/10 mb-2 shadow-2xl">
                  {isGeneratingImage ? (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3">
                      <div className="w-8 h-8 border-2 border-white/10 border-t-white/40 rounded-full animate-spin"></div>
                      <span className="text-[10px] text-white/40 uppercase tracking-widest font-bold">Creating...</span>
                    </div>
                  ) : (
                    <img src={generatedImage!} alt="Generated by FEX" className="w-full h-full object-cover" />
                  )}
                </div>
              )}

              {/* Wave visualizer */}
              <div className="flex items-end justify-center gap-1.5 h-10 w-full">
                {[...Array(8)].map((_, i) => (
                  <div 
                    key={i} 
                    className="w-1 rounded-full bg-white transition-all duration-150"
                    style={{ 
                      height: isSpeaking ? `${Math.random() * 80 + 20}%` : '4px',
                      opacity: isSpeaking ? 0.9 : 0.2,
                      animationDelay: `${i * 0.05}s` 
                    }}
                  ></div>
                ))}
              </div>

              {/* Main Text */}
              <div className="w-full text-center px-4">
                <p className="text-white text-xl font-light tracking-tight leading-relaxed min-h-[2.5rem]">
                  {transcription || "Hola Soy FEX, ¿que necesitas?"}
                </p>
              </div>
            </div>

            {/* Characteristic 4-color stripe */}
            <div className="absolute bottom-0 left-0 right-0 h-1 flex">
              <div className={`flex-1 bg-[#4285F4] ${isSpeaking || isGeneratingImage ? 'brightness-125' : 'opacity-60'}`}></div>
              <div className={`flex-1 bg-[#EA4335] ${isSpeaking || isGeneratingImage ? 'brightness-125' : 'opacity-60'}`}></div>
              <div className={`flex-1 bg-[#FBBC05] ${isSpeaking || isGeneratingImage ? 'brightness-125' : 'opacity-60'}`}></div>
              <div className={`flex-1 bg-[#34A853] ${isSpeaking || isGeneratingImage ? 'brightness-125' : 'opacity-60'}`}></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ChatWrapper;
