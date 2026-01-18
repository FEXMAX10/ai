
import React from 'react';
import ChatWrapper from './components/ChatWrapper';

const App: React.FC = () => {
  return (
    <div className="h-screen w-full bg-[#0b0f19] text-white selection:bg-blue-500/30 overflow-hidden">
      <ChatWrapper />
    </div>
  );
};

export default App;
