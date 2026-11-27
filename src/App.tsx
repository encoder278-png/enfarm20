
import React, { useState, useEffect } from "react";
import {
  Tab,
  ChatMessage,
  AnalysisRecord,
  Alert,
  MarketCropPrice,
  FarmSettings,
  FarmerProfile
} from "./types";

import Sidebar from "./components/Sidebar";
import DashboardView from "./components/DashboardView";
import AiAssistantView from "./components/AiAssistantView";
import RoverMonitoringView from "./components/RoverMonitoringView";
import AnalysisResultsView from "./components/AnalysisResultsView";
import WeatherIntelligenceView from "./components/WeatherIntelligenceView";
import MarketIntelligenceView from "./components/MarketIntelligenceView";
import RecommendationsView from "./components/RecommendationsView";
import AlertsCenterView from "./components/AlertsCenterView";
import ReportsView from "./components/ReportsView";
import HistoryView from "./components/HistoryView";
import SettingsView from "./components/SettingsView";
import FarmersView from "./components/FarmersView";
import WhatsAppChatView from "./components/WhatsAppChatView";

import { listenToFarmers, listenToAnalyses } from "./firestoreService";
import { Bell, Search, CloudSun } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";

export default function App() {
  const [showSplash, setShowSplash] = useState(true);

useEffect(() => {
  const timer = window.setTimeout(() => {
    setShowSplash(false);
  }, 1500);

  return () => window.clearTimeout(timer);
}, []);
  const [activeTab, setActiveTab] = useState<Tab>(Tab.DASHBOARD);
  const [selectedAnalysisId, setSelectedAnalysisId] = useState<string | null>(null);

  // Real records loaded from Firestore
  const [analyses, setAnalyses] = useState<AnalysisRecord[]>([]);
  const [farmers, setFarmers] = useState<FarmerProfile[]>([]);

  // Alerts remain empty until a real alerts source is connected
  const [alerts, setAlerts] = useState<Alert[]>([]);

  // Chat state
  const [chatHistory, setChatHistory] = useState<ChatMessage[]>([]);
  const [groundingSources, setGroundingSources] = useState<
    { title: string; uri: string }[]
  >([]);
  const [isChatGenerating, setIsChatGenerating] = useState(false);

  const [selectedFarmer, setSelectedFarmer] = useState<FarmerProfile | null>(null);

  // Empty settings structure.
  // These are blank defaults, not real farm information.
  const [farmSettings, setFarmSettings] = useState<FarmSettings>({
    farmName: "",
    ownerName: "",
    location: "",
    farmSizeAcres: 0,
    primaryCrops: [],
    soilType: "",
    irrigationMethod: "",
    autoAlertsEnabled: false,
    apiGroundingEnabled: false
  });

  // Listen for real farmer records
  useEffect(() => {
    const unsubscribe = listenToFarmers((liveFarmers) => {
      setFarmers(liveFarmers);
    });

    return () => unsubscribe();
  }, []);

  // Listen for real assessments stored in Firestore
  useEffect(() => {
    const unsubscribe = listenToAnalyses((liveAnalyses) => {
      setAnalyses(liveAnalyses);
    });

    return () => unsubscribe();
  }, []);

  // No fabricated market prices
  const [marketPrices] = useState<MarketCropPrice[]>([]);

  // Alert actions
  const markAlertAsRead = (id: string) => {
    setAlerts((previous) =>
      previous.map((alert) =>
        alert.id === id ? { ...alert, read: true } : alert
      )
    );
  };

  const clearAlertLogs = () => {
    setAlerts([]);
  };

  // Save settings in the current application state.
  // Persistent settings storage still needs a Firestore connection.
  const saveFarmSettings = (newSettings: FarmSettings) => {
    setFarmSettings(newSettings);
  };

  // AI chat
  const handleSendChatMessage = async (text: string) => {
    if (isChatGenerating || !text.trim()) return;

    const userMsg: ChatMessage = {
      id: Math.random().toString(),
      role: "user",
      text,
      timestamp: new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit"
      })
    };

    const updatedHistory = [...chatHistory, userMsg];

    setChatHistory(updatedHistory);
    setIsChatGenerating(true);

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          message: text,
          history: updatedHistory
        })
      });

      if (!response.ok) {
        throw new Error("Chat API request failed");
      }

      const data = await response.json();

      const apiResponseMsg: ChatMessage = {
        id: Math.random().toString(),
        role: "model",
        text: data.text || "No response was returned.",
        timestamp: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit"
        })
      };

      setChatHistory((previous) => [...previous, apiResponseMsg]);

      if (Array.isArray(data.groundingSources)) {
        setGroundingSources(data.groundingSources);
      }
    } catch (error) {
      console.error("Chat request failed:", error);

      const errorMessage: ChatMessage = {
        id: Math.random().toString(),
        role: "model",
        text: "Samahani, huduma ya AI haipatikani sasa hivi. Tafadhali jaribu tena baadaye.",
        timestamp: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit"
        })
      };

      setChatHistory((previous) => [...previous, errorMessage]);
    } finally {
      setIsChatGenerating(false);
    }
  };

  const unreadAlertsCount = alerts.filter((alert) => !alert.read).length;

  return (
    <>
  <AnimatePresence>
    {showSplash && (
      <motion.div
        key="enfarm-splash"
        initial={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.5 }}
        className="fixed inset-0 z-[100] flex flex-col items-center justify-center bg-[#F5F6F2]"
      >
        <motion.img
          src="/pwa-512x512.png"
          alt="EnFarm"
          initial={{ scale: 0.85, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ duration: 0.6 }}
          className="w-28 h-28 rounded-[28px] shadow-xl"
        />

        <h1 className="mt-5 text-3xl font-bold tracking-tight text-[#174B32]">
          EnFarm
        </h1>

        <p className="mt-2 text-sm text-[#64816D]">
          Smart Farming. Better Tomorrow.
        </p>

        <div className="mt-10 flex flex-col items-center gap-3">
          <div className="w-32 h-1.5 rounded-full bg-[#DCE9DE] overflow-hidden">
            <motion.div
              className="h-full rounded-full bg-[#27834C]"
              initial={{ width: "0%" }}
              animate={{ width: "100%" }}
              transition={{ duration: 1.4, ease: "easeInOut" }}
            />
          </div>

          <span className="text-xs text-[#64816D]">
            Loading EnFarm...
          </span>
        </div>
      </motion.div>
    )}
  </AnimatePresence>
    <div className="flex h-screen bg-[#0b0e14] text-slate-100 font-sans overflow-hidden select-none">

      {/* Sidebar */}
      <Sidebar
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        unreadAlertsCount={unreadAlertsCount}
        farmSettings={farmSettings}
      />

      {/* Main application panel */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden relative">


        {/* Main content */}
        <main className="flex-1 min-h-0 bg-[#0b0e14] relative overflow-hidden">
          <AnimatePresence mode="wait">

            {activeTab === Tab.DASHBOARD && (
              <DashboardView
                setActiveTab={setActiveTab}
                farmers={farmers}
                analyses={analyses}
                alerts={alerts}
              />
            )}

            {activeTab === Tab.AI_ASSISTANT && (
              <AiAssistantView
                chatHistory={chatHistory}
                onSendMessage={handleSendChatMessage}
                isGenerating={isChatGenerating}
                groundingSources={groundingSources}
              />
            )}

            {activeTab === Tab.UPLOAD_ANALYSIS && (
              <RoverMonitoringView />
            )}

            {activeTab === Tab.ANALYSIS_RESULTS && (
              <AnalysisResultsView
                analyses={analyses}
                selectedId={selectedAnalysisId}
                onSelectId={setSelectedAnalysisId}
                setActiveTab={setActiveTab}
              />
            )}
            
{activeTab === Tab.REPORTS && (
  <ReportsView
    analyses={analyses}
    farmers={farmers}
    onSelectAnalysis={(record) => {
      setSelectedAnalysisId(record.id);
      setActiveTab(Tab.ANALYSIS_RESULTS);
    }}
  />
)}


            {activeTab === Tab.WEATHER_INTELLIGENCE && (
              <div className="h-full flex items-center justify-center p-6">
                <div className="max-w-md text-center">
                  <CloudSun className="w-10 h-10 text-slate-500 mx-auto mb-4" />
                  <h2 className="text-lg font-semibold text-white">
                    Weather data unavailable
                  </h2>
                  <p className="text-sm text-slate-400 mt-2">
                    Weather information will appear here when a live weather
                    data connection is available.
                  </p>
                </div>
              </div>
            )}

            {activeTab === Tab.MARKET_INTELLIGENCE && (
              marketPrices.length > 0 ? (
                <MarketIntelligenceView prices={marketPrices} />
              ) : (
                <div className="h-full flex items-center justify-center p-6">
                  <div className="max-w-md text-center">
                    <h2 className="text-lg font-semibold text-white">
                      Market data unavailable
                    </h2>
                    <p className="text-sm text-slate-400 mt-2">
                      No verified market prices have been connected yet.
                    </p>
                  </div>
                </div>
              )
            )}

            {activeTab === Tab.AI_RECOMMENDATIONS && (
              <RecommendationsView key={Tab.AI_RECOMMENDATIONS} />
            )}

            {activeTab === Tab.ALERTS_CENTER && (
              <AlertsCenterView
                alerts={alerts}
                onMarkRead={markAlertAsRead}
                onClearAll={clearAlertLogs}
                setActiveTab={setActiveTab}
              />
            )}

            {activeTab === Tab.HISTORY && (
              <HistoryView
                analyses={analyses}
                onSelectAnalysis={(record) => {
                  setSelectedAnalysisId(record.id);
                  setActiveTab(Tab.ANALYSIS_RESULTS);
                }}
                setActiveTab={setActiveTab}
              />
            )}

            {activeTab === Tab.SETTINGS && (
              <SettingsView
                settings={farmSettings}
                onSaveSettings={saveFarmSettings}
              />
            )}

            {activeTab === Tab.FARMERS && (
              <FarmersView
                farmers={farmers}
                onOpenChat={(farmer) => {
                  setSelectedFarmer(farmer);
                  setActiveTab(Tab.WHATSAPP_CHAT);
                }}
              />
            )}

            {activeTab === Tab.WHATSAPP_CHAT && (
              <WhatsAppChatView
                farmers={farmers}
                selectedFarmer={selectedFarmer}
                onSelectFarmer={setSelectedFarmer}
              />
            )}

          </AnimatePresence>
        </main>
      </div>
    </div>
    </>
  );
}
